package riffet.ui.state

import kotlinx.coroutines.sync.Mutex
import riffet.cache.SyncWindow
import riffet.contracts.NativeHistoryState
import riffet.contracts.Run
import riffet.contracts.TimelineRow
import riffet.core.PENDING_ROW_POS
import riffet.core.StoredSubagent
import riffet.core.SubagentTranscript
import riffet.core.isActive
import riffet.core.isSteer
import riffet.core.isWithdrawn
import riffet.core.TimelineItem
import riffet.core.pendingUserItem
import riffet.core.rowRun
import riffet.core.timelineItem
import riffet.core.timelineItemTime
import riffet.core.userRowKey
import riffet.ui.timeline.instantMillis

/** A built item and what it was built from: the same row instance and Run build the same item. */
internal class CachedItem(val row: TimelineRow?, val run: Run?, val item: TimelineItem)

/** One built timeline, carried out of the background build. */
internal class LaneBuild(
    val timeline: List<TimelineItem>,
    val history: NativeHistoryState?,
    val hasAfter: Boolean,
    val truncated: Map<String, Long>,
    val subagents: List<StoredSubagent>,
)

/** The open conversation's main lane: its rows, and the items built from them. */
internal class MainLane(val sessionId: String, window: SyncWindow) {
    val rows = LaneRows(window)
    val writeLock = Mutex()
    // The applied cursor can advance before the owner receives a background build. A redial
    // reuses this lane, so it must finish that publication even when the server has no delta.
    var pendingPublication = false
    // Only the first uncached read can defer publication. The control frame may overtake
    // both the snapshot and its deltas, so a target alone never proves the rows are ready.
    class InitialRead(val generation: String, var headSeq: Long? = null)
    var initialRead: InitialRead? = null

    fun awaitingHistory(): Boolean {
        val read = initialRead ?: return false
        val target = read.headSeq ?: return true
        val cursor = rows.applied ?: return true
        return cursor.generation != read.generation || cursor.seq < target
    }

    var restored = false
    /** Latest live control generation; the resident window can temporarily belong to an older one. */
    var interactionGeneration: String? = null

    /** Full rows fetched for truncated ones, kept while the row's seq is the one they were fetched for. */
    val expanded = HashMap<String, TimelineRow>()
    private var items = HashMap<String, CachedItem>()
    private var subagents: List<StoredSubagent> = emptyList()
    /**
     * Local non-steer sends (and a newly created session's opening receipt) drawn before the
     * server's `user` row landed. Each key records the generation it started under and stays pinned
     * until the data plane covers it (`covered`), rather than guessing from `Run` delivery / `nativeMessageId`.
     */
    private val handoffGenerations = HashMap<String, String?>()
    private var seededReceiptKey: String? = null

    fun build(runs: List<Run>, receiptKey: String? = null): LaneBuild {
        val byId = runs.associateBy { it.id }
        val byCommand = runs.filter { it.commandId.isNotEmpty() }.associateBy { it.commandId }
        val window = rows.window
        val failedRunIds = HashSet<String>()
        val failedTurnIds = HashSet<String>()
        for (row in window.list) {
            if (row.body !is TimelineRow.Body.Status || row.event.type != "run_failed") continue
            row.runId?.let(failedRunIds::add)
            row.event.runId?.let(failedRunIds::add)
            row.event.nativeTurnId?.let(failedTurnIds::add)
        }
        fun failureShown(run: Run?): Boolean = failureShown(run, failedRunIds, failedTurnIds)
        val timeline = ArrayList<TimelineItem>(window.size + 2)
        val cached = HashMap<String, CachedItem>(window.size)
        val covered = HashSet<String>()
        val truncated = LinkedHashMap<String, Long>()
        val children = ArrayList<StoredSubagent>()
        for (held in window.list) {
            val full = expanded[held.key]?.takeIf { it.seq == held.seq }
            val row = full ?: held
            val run = rowRun(row, byId, byCommand)
            val body = row.body
            // A pending=queued row stands in for a queued/submitting Run before the CLI echoes it.
            // Without its live Run (pre-Hello restored cache / prefetch / row ahead of Run), or after
            // the Run has been withdrawn (cancelled, edited back, replaced by steer — matches web
            // `sync/rows.ts`), never leak it into the transcript body.
            if (body is TimelineRow.Body.User && body.pending == TimelineRow.Pending.QUEUED && (run == null || run.isWithdrawn())) {
                if (run != null) {
                    covered += row.key
                    row.runId?.let(covered::add)
                }
                continue
            }
            val previous = items[row.key]
            val shown = body is TimelineRow.Body.User && failureShown(run)
            val item = if (previous != null && previous.row === row && previous.run == run &&
                ((previous.item as? TimelineItem.User)?.failureShown ?: false) == shown) previous.item
            else timelineItem(row, sessionId, run, shown)
            if (item != null) {
                timeline += item
                cached[row.key] = CachedItem(row, run, item)
            }
            if (body is TimelineRow.Body.User) {
                covered += row.key
                row.runId?.let(covered::add)
            }
            if (full == null) held.truncated?.let { truncated[held.key] = it.bytes }
            (row.body as? TimelineRow.Body.Tool)?.subagent?.let { child ->
                val toolCallId = child.lane.removePrefix("sub:").ifEmpty { return@let }
                children += StoredSubagent(
                    toolCallId,
                    SubagentTranscript(
                        agentId = child.agentId,
                        subagentType = child.subagentType,
                        title = child.title,
                        model = child.model,
                        events = emptyList(),
                        running = child.running,
                        status = child.status,
                        turnId = child.turnId,
                        startedAt = child.startedAt,
                        endedAt = child.endedAt,
                    ),
                )
            }
        }
        expanded.keys.retainAll { key -> window.row(key)?.let { expanded[key]?.seq == it.seq } == true }
        val generation = window.generation
        if (receiptKey != null && receiptKey != seededReceiptKey) {
            seededReceiptKey = receiptKey
            if (receiptKey !in handoffGenerations) handoffGenerations[receiptKey] = generation
        }
        for (run in runs) {
            if (run.native?.fingerprint == "client-pending" && !run.isSteer()) {
                val key = userRowKey(run)
                if (key !in handoffGenerations) handoffGenerations[key] = generation
            }
        }
        if (handoffGenerations.isNotEmpty()) {
            val byKey = HashMap<String, Run>(runs.size)
            for (run in runs) {
                val key = userRowKey(run)
                val prior = byKey[key]
                if (prior == null || prior.native?.fingerprint == "client-pending") byKey[key] = run
            }
            val oldestPlacedAt = if (window.hasBefore && !window.hasAfter) {
                window.list.firstOrNull { it.pos < PENDING_ROW_POS }?.let { instantMillis(it.event.createdAt) }
            } else null
            val iterator = handoffGenerations.entries.iterator()
            while (iterator.hasNext()) {
                val entry = iterator.next()
                val key = entry.key
                val run = byKey[key]
                if (run == null || key in covered || run.id in covered) {
                    iterator.remove()
                    continue
                }
                if (entry.value == null && generation != null) entry.setValue(generation)
                if (run.native?.fingerprint == "client-pending") continue
                if (run.isSteer() || run.isWithdrawn()) {
                    iterator.remove()
                    continue
                }
                val terminal = run.isHandoffTerminal()
                if (!terminal) continue
                val superseded = entry.value != null && generation != null && entry.value != generation
                val runAt = instantMillis(run.createdAt)
                val scrolledAboveWindow = oldestPlacedAt != null && runAt != null && runAt < oldestPlacedAt
                if (superseded || scrolledAboveWindow) iterator.remove()
            }
        }
        // Locate each missing send against the same server page, before adding any local rows.
        val insertions = mutableMapOf<Int, MutableList<TimelineItem>>()
        for (run in runs) {
            val key = userRowKey(run)
            if (key in covered || run.id in covered) continue
            val awaitingHandoff = key in handoffGenerations && !window.hasAfter
            val localOnly = run.native?.fingerprint == "client-pending" || key == receiptKey
            // Before the server's first snapshot establishes a window generation, only synthesize rows
            // for this device's own pending sends / opening receipt — not server runs from Hello.
            if (!awaitingHandoff && (!needsLocalRow(run) || (generation == null && !localOnly))) continue
            val index = localRowIndex(run, timeline, window, awaitingHandoff) ?: continue
            val previous = items[key]
            val shown = failureShown(run)
            val item = if (previous != null && previous.row == null && previous.run == run &&
                (previous.item as? TimelineItem.User)?.failureShown == shown) previous.item
            else pendingUserItem(run).copy(failureShown = shown)
            insertions.getOrPut(index) { mutableListOf() }.add(item)
            cached[key] = CachedItem(null, run, item)
        }
        for (index in insertions.keys.sortedDescending()) {
            val group = insertions.getValue(index)
            if (group.size > 1) group.sortBy { instantMillis(it.event.createdAt) ?: Long.MAX_VALUE }
            timeline.addAll(index, group)
        }
        items = cached
        if (children != subagents) subagents = children
        val history = generation?.let {
            NativeHistoryState(it, cursor = window.firstPos?.takeIf { window.hasBefore }?.let { pos -> "pos:$pos" }, hasMore = window.hasBefore)
        }
        return LaneBuild(timeline, history, window.hasAfter, truncated, subagents)
    }
}

/** Server positions order the page. A provisional send can only choose a gap between those rows. */
private fun localRowIndex(run: Run, page: List<TimelineItem>, window: RowWindow, awaitingHandoff: Boolean = false): Int? {
    val queued = !run.isSteer() && (run.isActive() || (awaitingHandoff && run.native?.fingerprint != "client-pending"))
    if (queued && window.hasAfter) return null
    val at = instantMillis(run.createdAt) ?: return page.size.takeUnless { window.hasAfter }
    // In-flight prompts wait behind the current turn, including output written after they were sent.
    val start = if (queued) page.indexOfLast { it.event.sequence < PENDING_ROW_POS } + 1 else 0
    val index = (start until page.size).firstOrNull { i ->
        (instantMillis(timelineItemTime(page[i])) ?: Long.MIN_VALUE) > at
    } ?: page.size
    // A device-only outbox entry or one awaiting its server row has no server row to page back to.
    if (!window.hasAfter && (awaitingHandoff || run.native?.fingerprint == "client-pending")) return index
    if (!queued && index == 0 && window.hasBefore) {
        val first = instantMillis(page.firstOrNull()?.event?.createdAt)
        if (first == null || at < first) return null
    }
    if (index == page.size && window.hasAfter) {
        val last = instantMillis(page.lastOrNull()?.let(::timelineItemTime))
        if (last == null || at > last) return null
    }
    return index
}
