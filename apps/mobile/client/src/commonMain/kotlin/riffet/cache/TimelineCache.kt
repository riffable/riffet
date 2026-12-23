package riffet.cache

import kotlin.coroutines.CoroutineContext
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.IO
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import riffet.contracts.NativeContext
import riffet.contracts.RiffetJson
import riffet.contracts.SyncLane
import riffet.contracts.SyncOutline
import riffet.contracts.TimelineRow
import riffet.core.TimelineItem
import riffet.core.timelineItem
import riffet.core.toolView
import riffet.ui.state.traceAsyncBegin
import riffet.ui.state.traceAsyncEnd
import riffet.ui.state.traced
import riffet.ui.timeline.platformNowMillis

/** The lane every conversation has; a subagent's is `sub:<toolCallId>`. */
const val MAIN_LANE: SyncLane = "main"

/**
 * What the device holds of one lane besides its rows: the [generation] and lane seq ([lastSeq]) a
 * dial resumes from, and what the conversation's screen draws before the server answers.
 */
@Serializable
data class TimelineMeta(
    val version: Int = TIMELINE_FORMAT,
    val sessionId: String,
    val lane: SyncLane = MAIN_LANE,
    val generation: String,
    /** The lane seq the rows are current to; null when they cannot be resumed from (a torn write). */
    val lastSeq: Long? = null,
    /** Older rows exist on the server. */
    val hasBefore: Boolean = false,
    val rows: Int = 0,
    /** Lines in the log; a replay that reads any other number cannot vouch for [lastSeq]. */
    val ops: Int = 0,
    val logBytes: Long = 0,
    /** The log's size when it was last rewritten whole; appends past twice this compact it. */
    val compactBytes: Long = 0,
    val activity: String? = null,
    val context: NativeContext? = null,
    val outline: SyncOutline? = null,
    /** When the rows were last confirmed by the server, in epoch milliseconds. */
    val syncedAt: Long,
    val accessedAt: Long,
    /** An older cache without this flag can vouch for the latest page only with a resume cursor. */
    val hasAfter: Boolean = lastSeq == null,
    /** Identity of a full rewrite. Appends retain it and advance [ops]. */
    val logId: String? = null,
)

private val TimelineMeta.revision: String? get() = logId?.let { "$it:$ops" }

/** [sizes] holds each row's wire size (its JSON), read off its log line, so the window need not encode it again. */
class CachedTimeline(val meta: TimelineMeta, val rows: List<TimelineRow>, internal val sizes: List<Int>? = null)

/**
 * One lane to store. [rows] is the whole window in `pos` order; [changed] and [deleted] name what
 * moved since the previous save of the same generation, so the log only grows by them. A null
 * [changed] rewrites the log.
 */
class TimelineSnapshot(
    val sessionId: String,
    val lane: SyncLane = MAIN_LANE,
    val generation: String,
    val lastSeq: Long?,
    val hasBefore: Boolean,
    val rows: List<TimelineRow>,
    val changed: Set<String>? = null,
    val deleted: Set<String> = emptySet(),
    val context: NativeContext? = null,
    val activity: String? = null,
    val outline: SyncOutline? = null,
    /** False for rows that were not just confirmed by the server; the previous `syncedAt` stays. */
    val synced: Boolean = true,
    /** Wire sizes (each row's JSON) by key, as the window measured them; a row without one is encoded to measure it. */
    internal val sizes: Map<String, Int>? = null,
    val hasAfter: Boolean = false,
)

/**
 * The device copy of sync v3 lanes (docs/SYNC-V3.md, 预算): per lane its generation, lane seq and
 * window of rows, capped at [window], and 64 MiB in total, least recently read evicted first.
 *
 * `servers/<server>/v3/<lane>.log` is a replay log, one line per change: an upserted row or a deleted
 * key. Rows change in place (a streaming answer is the same row many times), so saves append only
 * what moved and the log is rewritten whole once it is mostly superseded. `<lane>.meta` is written
 * after it; a process killed in between leaves more lines than the meta counts, and the replay then
 * keeps the rows but forgets [TimelineMeta.lastSeq], so the next dial asks for a snapshot instead of
 * resuming from a seq the rows may not reach.
 *
 * Like [TranscriptCache] it is disposable: anything that does not read is dropped. With an [index],
 * the main lanes are searchable; a save marks the session and [indexPending] catches up outside the lock.
 */
class TimelineCache(
    private val files: LocalFiles,
    serverUrl: String,
    private val io: CoroutineContext = Dispatchers.IO,
    private val now: () -> Long = ::platformNowMillis,
    val window: SyncWindow = platformSyncWindow,
    private val budgetBytes: Long = DEFAULT_BUDGET_BYTES,
    private val index: TranscriptIndex? = null,
    /** The previous store must finish its last writes before this instance reads any metadata. */
    private val previousWrites: Job? = null,
) {
    private val root = "servers/${safeName(serverUrl.trimEnd('/').lowercase())}/v3"
    private val mutex = Mutex()
    private val metadata = mutableMapOf<String, TimelineMeta>()
    private var listed = false
    // A miss has no logId. Don't repopulate missing rows after a purge, even on a miss → write → miss.
    private var removals = 0L

    /** Lanes whose `accessedAt` moved by a read but is not on disk yet; the next save writes them. */
    private val touched = mutableSetOf<String>()
    // Only logs read or successfully written in this instance can be appended or searched.
    private val verified = mutableSetOf<String>()

    /** Conversations deleted on the server: a save still in flight for one writes nothing. */
    private val deleted = mutableSetOf<String>()

    private val indexMutex = Mutex()
    private var indexClosed = false
    private val pending = mutableMapOf<String, Long>()
    private var changes = 0L
    private val _indexChanges = MutableStateFlow(0L)

    /** Moves whenever the index falls behind; a caller runs [indexPending] once it settles. */
    val indexChanges: StateFlow<Long> = _indexChanges.asStateFlow()

    suspend fun load(sessionId: String, lane: SyncLane = MAIN_LANE): CachedTimeline? = locked { traced("riffet.cache.load") { read(sessionId, lane) } }

    /** Foreground opens alone may spend a second worker on a full resident window. */
    internal suspend fun loadOpening(sessionId: String, worker: CoroutineContext): CachedTimeline? = locked {
        traceOpening("riffet.cache.load") { read(sessionId, MAIN_LANE, worker) }
    }

    // The opening reader may resume on another thread. The lock serialises spans per cache.
    private suspend inline fun <T> traceOpening(name: String, block: () -> T): T {
        traceAsyncBegin(name, hashCode())
        try { return block() } finally { traceAsyncEnd(name, hashCode()) }
    }

    suspend fun meta(sessionId: String, lane: SyncLane = MAIN_LANE): TimelineMeta? = locked { metadataFor(laneKey(sessionId, lane)) }

    suspend fun save(snapshot: TimelineSnapshot) = locked { traced("riffet.cache.save") { write(snapshot) } }

    /** Notification text and the background pass can both request changes from the same cursor. */
    internal suspend fun readForPrefetch(sessionId: String): Prefetch = locked {
        val stored = traced("riffet.cache.load") { read(sessionId, MAIN_LANE) }
        Prefetch(sessionId, stored, removals)
    }

    internal inner class Prefetch(
        private val sessionId: String,
        val stored: CachedTimeline?,
        private val removedAtRead: Long,
    ) {
        suspend fun save(snapshot: TimelineSnapshot) = locked {
            require(snapshot.sessionId == sessionId && snapshot.lane == MAIN_LANE)
            val current = metadata[laneKey(sessionId, MAIN_LANE)]
            val base = stored?.meta
            if (base == null) {
                if (current != null || removals != removedAtRead) return@locked
            } else {
                // A read only touches accessedAt. Even a delta with zero ops can advance lastSeq.
                if (current?.copy(accessedAt = base.accessedAt) != base) return@locked
                if (base.generation == snapshot.generation && base.lastSeq != null &&
                    snapshot.lastSeq != null && snapshot.lastSeq < base.lastSeq) return@locked
            }
            traced("riffet.cache.save") { write(snapshot) }
        }
    }

    private fun write(snapshot: TimelineSnapshot) {
        if (snapshot.sessionId in deleted) return
        val key = laneKey(snapshot.sessionId, snapshot.lane)
        val previous = metadataFor(key)
        val time = now()
        val lines = Lines()
        val rows = capped(snapshot.rows.inPositionOrder(), lines, known = snapshot.sizes)
        val trimmed = rows.size < snapshot.rows.size
        val changed = snapshot.changed
        var appended: String? = null
        var appendedOps = 0
        var appendedBytes = 0
        if (key in verified && previous?.logId != null && previous.version == TIMELINE_FORMAT && previous.generation == snapshot.generation && changed != null && !trimmed) {
            val byKey = HashMap<String, String>(rows.size)
            for (row in rows) if (row.key in changed) byKey[row.key] = lines.line(row)
            appended = buildString {
                for (line in byKey.values) append(line).also { appendedOps += 1 }
                for (deleted in snapshot.deleted) if (deleted !in byKey) {
                    append(RiffetJson.instance.encodeToString(TimelineOp.serializer(), TimelineOp(delete = deleted))).append('\n')
                    appendedOps += 1
                }
            }
            appendedBytes = appended.encodeToByteArray().size
            val grown = previous.logBytes + appendedBytes
            // Mostly superseded lines: rewrite it whole rather than replay them on every open.
            if (grown > 2 * previous.compactBytes + COMPACT_SLACK_BYTES || previous.ops + appendedOps > 3 * rows.size + COMPACT_SLACK_OPS) appended = null
        }
        val path = logPath(key)
        val ops: Int
        val logBytes: Long
        val compactBytes: Long
        val logId: String
        verified.remove(key)
        if (appended != null && previous?.logId != null) {
            logId = previous.logId
            if (appended.isNotEmpty()) files.append(path, appended)
            ops = previous.ops + appendedOps
            logBytes = previous.logBytes + appendedBytes
            compactBytes = previous.compactBytes
        } else {
            logId = newLogId()
            val text = lines.text(rows, logId)
            files.write(path, text)
            ops = rows.size
            logBytes = files.size(path)
            compactBytes = logBytes
        }
        val meta = TimelineMeta(
            sessionId = snapshot.sessionId,
            lane = snapshot.lane,
            generation = snapshot.generation,
            lastSeq = snapshot.lastSeq,
            hasBefore = snapshot.hasBefore || trimmed,
            hasAfter = snapshot.hasAfter,
            rows = rows.size,
            ops = ops,
            logId = logId,
            logBytes = logBytes,
            compactBytes = compactBytes,
            activity = snapshot.activity ?: previous?.activity,
            context = snapshot.context ?: previous?.context.takeIf { previous?.generation == snapshot.generation },
            outline = snapshot.outline ?: previous?.outline.takeIf { previous?.generation == snapshot.generation },
            syncedAt = if (snapshot.synced || previous == null) time else previous.syncedAt,
            accessedAt = time,
        )
        writeMeta(key, meta)
        verified += key
        if (snapshot.lane == MAIN_LANE && (appended == null || appended.isNotEmpty())) markPending(snapshot.sessionId)
        evict(keep = key)
        writeTouched()
    }

    /** Drops one lane, e.g. a generation the server replaced: its rows can never be resumed. */
    suspend fun forget(sessionId: String, lane: SyncLane = MAIN_LANE) = locked { forgetLocked(laneKey(sessionId, lane)) }

    /** A conversation deleted on the server: every lane of it, and (on the next index pass) its search entries. */
    suspend fun forgetSession(sessionId: String) = locked {
        deleted += sessionId
        allMetadata().filterValues { it.sessionId == sessionId }.keys.toList().forEach(::forgetLocked)
        markPending(sessionId)
    }

    /** Drops everything stored for this server. */
    suspend fun clear() = locked {
        removals++
        files.deleteTree(root)
        metadata.clear()
        listed = true
        touched.clear()
        verified.clear()
        if (index != null) {
            pending.clear()
            pending[CLEAR_INDEX] = ++changes
            _indexChanges.value = changes
        }
    }

    suspend fun search(query: String, limit: Int = SEARCH_LIMIT, sessionId: String? = null): List<IndexHit> =
        searchCurrent { it.search(query, limit, sessionId) }

    internal suspend fun searchInSessions(query: String, sessionIds: Set<String>, limit: Int = SEARCH_LIMIT): List<IndexHit> {
        if (sessionIds.isEmpty()) return emptyList()
        return searchCurrent { (it as? ScopedTranscriptIndex)?.searchInSessions(query, limit, sessionIds).orEmpty() }
    }

    /** A hit can outlive its transcript, or even the process that replaced the transcript. */
    private suspend fun searchCurrent(queryIndex: (TranscriptIndex) -> List<IndexHit>): List<IndexHit> {
        val index = index ?: return emptyList()
        val (hits, versions) = indexed {
            withContext(io) { runCatching { queryIndex(index) to index.versions() }.getOrNull() }
        } ?: return emptyList()
        val current = mutableSetOf<String>()
        for (id in hits.map { it.sessionId }.distinct()) {
            val key = laneKey(id, MAIN_LANE)
            locked {
                val meta = metadataFor(key)
                // A torn rewrite changes the header and a torn append changes the length.
                // Do not parse entire transcripts under the cache lock for an FTS query.
                val matches = meta?.logId != null && meta.revision == versions[id] &&
                    (key in verified || (files.size(logPath(key)) == meta.logBytes && files.hasPrefix(logPath(key), logHeader(meta.logId))))
                if (matches) {
                    verified += key
                    current += id
                } else if (id !in pending) markPending(id)
            }
        }
        return locked {
            hits.filter { hit ->
                hit.sessionId in current && metadataFor(laneKey(hit.sessionId, MAIN_LANE))?.revision == versions[hit.sessionId]
            }
        }
    }

    /** Repair missed saves AND missed deletes after a crash before the deferred index pass. */
    suspend fun indexMissing() {
        val index = index ?: return
        val known = indexed { withContext(io) { runCatching { index.versions() }.getOrNull() } } ?: return
        locked {
            val main = allMetadata().values.filter { it.lane == MAIN_LANE }.associateBy { it.sessionId }
            for ((id, meta) in main) if (meta.revision == null || known[id] != meta.revision) markPending(id)
            for (id in known.keys - main.keys) markPending(id)
        }
    }

    /** Decode outside the cache lock. Only the revision we actually indexed can retire its work. */
    suspend fun indexPending() {
        while (indexOne()) { /* drain */ }
    }

    /** A scheduling boundary between documents. Never suspend for admission inside either mutex. */
    internal suspend fun indexOne(): Boolean {
        val index = index ?: return false
        val (id, change, source) = locked {
            val (id, change) = pending.entries.firstOrNull()?.toPair() ?: return@locked null
            val key = laneKey(id, MAIN_LANE)
            Triple(id, change, metadataFor(key)?.let { it to files.read(logPath(key)) })
        } ?: return false
        val meta = source?.first
        val decoded = source?.second?.let { withContext(io) { replay(it) } }
        if (meta != null && (decoded == null || !decoded.matches(meta))) {
            // Loading repairs torn logs, upgrades old logs or forgets a missing file.
            load(id)
            return true
        }
        val done = indexed {
            withContext(io) {
                try {
                    when {
                        id == CLEAR_INDEX -> index.clear()
                        decoded == null -> index.forget(id)
                        else -> index.replaceVersioned(id, rowIndexEntries(id, decoded.rows), checkNotNull(meta?.revision))
                    }
                    true
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    false
                }
            }
        }
        if (done != true) return false
        return locked {
            if (pending[id] == change) pending.remove(id)
            pending.isNotEmpty()
        }
    }

    /** Closes the index once any pass in flight is done. */
    suspend fun close() {
        previousWrites?.join()
        val index = index ?: return
        indexMutex.withLock {
            if (indexClosed) return@withLock
            indexClosed = true
            withContext(io) { runCatching { index.close() } }
        }
    }

    private suspend fun <T> indexed(block: suspend () -> T): T? {
        previousWrites?.join()
        return indexMutex.withLock { if (indexClosed) null else block() }
    }

    private suspend fun read(sessionId: String, lane: SyncLane, worker: CoroutineContext? = null): CachedTimeline? {
        val key = laneKey(sessionId, lane)
        val meta = traced("riffet.cache.meta") { metadataFor(key) } ?: return null
        val text = traced("riffet.cache.read") { files.read(logPath(key)) }
        if (text == null) {
            forgetLocked(key)
            return null
        }
        val replayed = if (worker != null && meta.rows == window.rows && meta.ops == meta.rows &&
            meta.version == TIMELINE_FORMAT && meta.logId != null && meta.logBytes == meta.compactBytes &&
            meta.logBytes == files.size(logPath(key)) && text.startsWith(logHeader(meta.logId)) && text.endsWith('\n')
        ) traceOpening("riffet.cache.replay") { replayFull(text, meta.rows, worker) }
        else traced("riffet.cache.replay") { replay(text) }
        if (replayed.rows.isEmpty() && meta.rows > 0) {
            forgetLocked(key)
            return null
        }
        val lines = Lines(replayed.lines)
        val sizes = ArrayList<Int>()
        val rows = capped(replayed.rows, lines, measured = sizes)
        // An interrupted append can leave a well-formed log and a newer meta. Its operation
        // count still matches, but the stored row count does not; that cursor must not skip rows.
        val exact = replayed.matches(meta)
        val trimmed = rows.size < replayed.rows.size
        val read = if (!exact || trimmed) {
            // Rewritten clean; a replay the meta cannot vouch for keeps its rows but not its seq.
            val logId = newLogId()
            val rewritten = lines.text(rows, logId)
            verified.remove(key)
            files.write(logPath(key), rewritten)
            val bytes = files.size(logPath(key))
            meta.copy(
                version = TIMELINE_FORMAT,
                logId = logId,
                lastSeq = meta.lastSeq.takeIf { exact },
                hasAfter = !exact || meta.hasAfter,
                context = meta.context.takeIf { exact },
                activity = meta.activity.takeIf { exact },
                outline = meta.outline.takeIf { exact },
                hasBefore = meta.hasBefore || trimmed,
                rows = rows.size,
                ops = rows.size,
                logBytes = bytes,
                compactBytes = bytes,
                accessedAt = now(),
            ).also {
                writeMeta(key, it)
                if (lane == MAIN_LANE) markPending(sessionId)
            }
        } else {
            meta.copy(accessedAt = now()).also {
                metadata[key] = it
                touched += key
            }
        }
        verified += key
        return CachedTimeline(read, rows, sizes)
    }

    /** Keep the newest whole-`pos` groups in the window. A save can supply known wire sizes.
     * On load, return those sizes in row order without encoding every line twice. */
    private fun capped(
        ordered: List<TimelineRow>,
        lines: Lines,
        known: Map<String, Int>? = null,
        measured: MutableList<Int>? = null,
    ): List<TimelineRow> {
        var bytes = 0L
        var rows = 0
        var hasPlaced = false
        var first = ordered.size
        var end = ordered.size
        while (end > 0) {
            val pos = ordered[end - 1].pos
            var start = end
            var groupBytes = 0L
            val groupSizes = if (measured != null) ArrayList<Int>() else null
            while (start > 0 && ordered[start - 1].pos == pos) {
                start -= 1
                val row = ordered[start]
                val size = known?.get(row.key) ?: (lines.length(row) - LINE_FRAME)
                groupBytes += size + LINE_FRAME
                groupSizes?.add(size)
            }
            val groupRows = end - start
            val groupIsPlaced = pos < riffet.core.PENDING_ROW_POS
            // Keep at least one placed `pos` group when placed rows exist so the stored window retains its paging anchor.
            val overBudget = rows + groupRows > window.rows || bytes + groupBytes > window.bytes
            if (first < ordered.size && overBudget && (hasPlaced || !groupIsPlaced)) break
            rows += groupRows
            bytes += groupBytes
            if (groupIsPlaced) hasPlaced = true
            first = start
            if (groupSizes != null) measured!!.addAll(groupSizes)
            end = start
            if (rows >= window.rows && hasPlaced) break
        }
        measured?.reverse()
        return ordered.subList(first, ordered.size)
    }

    private fun markPending(sessionId: String) {
        if (index == null) return
        pending[sessionId] = ++changes
        _indexChanges.value = changes
    }

    private suspend fun <T> locked(block: suspend () -> T): T {
        previousWrites?.join()
        return mutex.withLock { withContext(io) { block() } }
    }

    // An open or a search hit needs one lane. Only eviction, delete-all-lanes and
    // index repair need a complete inventory. Never replace a touched entry on that scan.
    private fun metadataFor(key: String): TimelineMeta? {
        metadata[key]?.let { return it }
        if (listed) return null
        val path = metaPath(key)
        val text = files.read(path) ?: return null
        val meta = runCatching { RiffetJson.instance.decodeFromString(TimelineMeta.serializer(), text) }.getOrNull()
        if (meta == null || meta.version !in 1..TIMELINE_FORMAT || laneKey(meta.sessionId, meta.lane) != key) {
            files.delete(path)
            files.delete(logPath(key))
            return null
        }
        metadata[key] = meta
        return meta
    }

    private fun allMetadata(): Map<String, TimelineMeta> {
        if (!listed) {
            for (name in files.list(root)) {
                if (name.endsWith(META_SUFFIX)) metadataFor(name.removeSuffix(META_SUFFIX))
            }
            listed = true
        }
        return metadata
    }

    private fun writeMeta(key: String, meta: TimelineMeta) {
        files.write(metaPath(key), RiffetJson.instance.encodeToString(TimelineMeta.serializer(), meta))
        metadata[key] = meta
        touched -= key
    }

    private fun writeTouched() {
        if (touched.isEmpty()) return
        for (key in touched.toList()) metadataFor(key)?.let { writeMeta(key, it) }
        touched.clear()
    }

    private fun forgetLocked(key: String) {
        removals++
        val meta = metadataFor(key)
        metadata.remove(key)
        files.delete(logPath(key))
        files.delete(metaPath(key))
        touched -= key
        verified -= key
        if (meta?.lane == MAIN_LANE) markPending(meta.sessionId)
    }

    private fun evict(keep: String) {
        val all = allMetadata()
        var total = all.values.sumOf { it.logBytes }
        if (total <= budgetBytes && all.size <= MAX_LANES) return
        for ((key, meta) in all.entries.sortedBy { it.value.accessedAt }.map { it.key to it.value }) {
            if (total <= budgetBytes && all.size <= MAX_LANES) break
            if (key == keep) continue
            total -= meta.logBytes
            forgetLocked(key)
        }
    }

    private fun logPath(key: String) = "$root/$key$LOG_SUFFIX"
    private fun metaPath(key: String) = "$root/$key$META_SUFFIX"
}

/** One line of a lane's log: a row as it now stands, or a key that left the lane. */
@Serializable
private class TimelineOp(val row: TimelineRow? = null, val delete: String? = null, val id: String? = null)

private fun newLogId() = Random.nextBytes(16).toHexString()
private fun logHeader(id: String) = RiffetJson.instance.encodeToString(TimelineOp.serializer(), TimelineOp(id = id)) + "\n"

/** [lines] is each row's line as the log holds it, without its newline: rewriting or measuring it needs no encode. */
private class Replay(val rows: List<TimelineRow>, val lines: Map<String, String>, val ops: Int, val clean: Boolean, val id: String?) {
    fun matches(meta: TimelineMeta): Boolean = meta.version == TIMELINE_FORMAT && id != null && id == meta.logId &&
        clean && ops == meta.ops && rows.size == meta.rows
}

private fun decodeOp(line: String): TimelineOp? = runCatching {
    cachedMessage(line)?.let { TimelineOp(row = it) }
        ?: RiffetJson.instance.decodeFromString(TimelineOp.serializer(), line)
}.getOrNull()

/** Split the writer's compact LF-only format into bounded slots. Only decoding runs in
 * parallel. The same ordered replay still checks the header, torn tail and every operation. */
private suspend fun replayFull(text: String, rows: Int, worker: CoroutineContext): Replay {
    val lines = text.split('\n', limit = rows + 3)
    if (lines.size != rows + 2 || '\r' in text) return replay(text)
    val decoded = arrayOfNulls<TimelineOp>(lines.size)
    fun decode(range: IntRange, context: CoroutineContext) {
        for (index in range) {
            context.ensureActive()
            decoded[index] = decodeOp(lines[index])
        }
    }
    val middle = 1 + rows / 2
    coroutineScope {
        launch(worker.minusKey(Job)) { decode(middle..rows, coroutineContext) }
        decode(0 until middle, coroutineContext)
    }
    currentCoroutineContext().ensureActive()
    return replay(text, lines.asSequence(), decoded)
}

/** The rows a log leaves, in `pos` order; a torn or unreadable line ends it. */
private fun replay(text: String, source: Sequence<String> = text.lineSequence(), decoded: Array<TimelineOp?>? = null): Replay {
    val rows = LinkedHashMap<String, TimelineRow>()
    val lines = HashMap<String, String>()
    var ops = 0
    var clean = text.endsWith('\n')
    var id: String? = null
    for ((index, line) in source.withIndex()) {
        if (line.isBlank()) continue
        val op = if (decoded == null) decodeOp(line) else decoded[index]
        if (op == null) {
            clean = false
            break
        }
        if (op.id != null && id == null && ops == 0) {
            id = op.id
            continue
        }
        ops += 1
        op.row?.let {
            rows[it.key] = it
            lines[it.key] = line
        }
        op.delete?.let {
            rows.remove(it)
            lines.remove(it)
        }
    }
    return Replay(rows.values.toList().inPositionOrder(), lines, ops, clean, id)
}

private val ROW_POSITION_ORDER = compareBy<TimelineRow> { it.pos }.thenBy { it.event.createdAt }.thenBy { it.key }

private fun List<TimelineRow>.inPositionOrder(): List<TimelineRow> =
    if ((1 until size).all { ROW_POSITION_ORDER.compare(this[it - 1], this[it]) <= 0 }) this else sortedWith(ROW_POSITION_ORDER)

/** Log lines by row key: the ones read from the log ([known], without their newline), others encoded once asked for. */
private class Lines(private val known: Map<String, String> = emptyMap()) {
    private val encoded = HashMap<String, String>()

    fun line(row: TimelineRow): String = known[row.key]?.let { it + "\n" } ?: encoded.getOrPut(row.key) {
        RiffetJson.instance.encodeToString(TimelineOp.serializer(), TimelineOp(row = row)) + "\n"
    }

    /** [line]'s length, without building it for a known one. */
    fun length(row: TimelineRow): Int = known[row.key]?.let { it.encodeToByteArray().size + 1 } ?: line(row).encodeToByteArray().size

    fun text(rows: List<TimelineRow>, id: String): String = buildString {
        append(logHeader(id))
        for (row in rows) append(line(row))
    }
}

/** What a log line adds to a row's wire size: `{"row":` before it, `}` and the newline after. */
private const val LINE_FRAME = 9

/** The searchable messages of a lane's rows; a row's `pos` is the scroll target. */
private fun rowIndexEntries(sessionId: String, rows: List<TimelineRow>): List<IndexEntry> = rows.mapNotNull { row ->
    val item = timelineItem(row, sessionId) ?: return@mapNotNull null
    val (role, text) = when (item) {
        is TimelineItem.User -> IndexRole.USER to item.text
        is TimelineItem.Assistant -> IndexRole.ASSISTANT to item.text
        is TimelineItem.Tool -> IndexRole.TOOL to toolView(item.event.base).title
        else -> return@mapNotNull null
    }
    if (text.isBlank()) null else IndexEntry(row.pos, role, text, item.event.createdAt)
}

/** A lane's file name: readable, collision-free, and the main lane's is its session's. */
private fun laneKey(sessionId: String, lane: SyncLane): String = safeName(if (lane == MAIN_LANE) sessionId else "$sessionId#$lane")

// Version 1 could persist a cursor ahead of its rows after a cancelled overlapping write.
// Keep its rows for offline display, but force a fresh snapshot before trusting its cursor.
// Version 3 binds equal-sized rewrites to their metadata with a log id.
private const val TIMELINE_FORMAT = 3
private const val LOG_SUFFIX = ".log"
private const val META_SUFFIX = ".meta"
private const val MAX_LANES = 300
private const val SEARCH_LIMIT = 60

/** A pending index entry that is not a session: clear the index. */
private const val CLEAR_INDEX = "\u0000clear"

/** Appends a log may take beyond twice its last compacted size, or beyond three lines a row. */
private const val COMPACT_SLACK_BYTES = 256L * 1024
private const val COMPACT_SLACK_OPS = 64

/** docs/SYNC-V3.md: the Kotlin clients keep 64 MiB of lanes. */
private const val DEFAULT_BUDGET_BYTES = 64L * 1024 * 1024
