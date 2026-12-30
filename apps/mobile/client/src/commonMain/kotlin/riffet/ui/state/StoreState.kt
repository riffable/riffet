package riffet.ui.state

import kotlinx.coroutines.ExperimentalForInheritanceCoroutinesApi
import kotlinx.coroutines.flow.FlowCollector
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import riffet.contracts.InboxEntry
import riffet.contracts.NativeActivitySummary
import riffet.contracts.NativeContext
import riffet.contracts.NativeDeliveryState
import riffet.contracts.NativeQueueHoldReason
import riffet.contracts.NativeHistoryState
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeRunConfig
import riffet.contracts.NativeRunDetails
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.Run
import riffet.contracts.RunState
import riffet.contracts.RunStatus
import riffet.contracts.Session
import riffet.contracts.SessionControlSnapshot
import riffet.contracts.SessionGoal
import riffet.contracts.SessionState
import riffet.core.StoredSubagent
import riffet.core.canRetry
import riffet.core.holdsUnconfirmed
import riffet.core.isBeingDelivered
import riffet.core.isDelivered
import riffet.core.isOutputActive
import riffet.core.isQueuedState
import riffet.core.isSettled
import riffet.core.isSteer
import riffet.core.isSubmitting
import riffet.core.isUncertain
import riffet.core.isWaiting
import riffet.core.standing
import riffet.core.TimelineItem
import riffet.core.timelineTurnKeys
import riffet.core.userRowKey
import riffet.ui.composer.OutboxEntry

/**
 * Everything the store knows about the open conversation, as one immutable value.
 *
 * Before this existed each field was its own `StateFlow` with several writers (stream frames, HTTP
 * answers, the outbox, the device copy, list polling) and every writer defended itself with its own
 * staleness token. Now there is one [StateStore]; a writer names the generation it was started in and
 * the reducer drops it when that generation is gone:
 *
 *  - [epoch] changes when the open conversation changes (select another one, or clear). An HTTP
 *    answer, a history page or a prefetch carries the epoch it started in.
 *  - [dial] changes with every subscription (redial, pause, sign-out) and gates stream frames.
 *  - [interactionObservation] fences dialog GET/POST across content, native-thread and generation
 *    changes within the same epoch, without invalidating the stream's dial.
 *
 * Readers get consistent views of this value: the public flows are projections of it, so two fields
 * read from one [StoreState] always belong to the same moment.
 */
internal data class StoreState(
    val epoch: Int = 0,
    val dial: Int = 0,
    val sessionId: String? = null,
    val selected: Session? = null,
    val timeline: List<TimelineItem> = emptyList(),
    /** Every send/run the client tracks, keyed by command id; see [Delivery]. */
    val deliveries: Map<String, Delivery> = emptyMap(),
    /**
     * Store-level: a created session's first prompt receipt, by session id. Unlike the rest of the
     * per-session state it survives epoch changes (only `clear` resets it), so leaving the new session
     * before its first frame and coming back still seeds the transcript with that prompt. It follows
     * the newest known copy of the run and is dropped once the run is observed or settled.
     */
    val createdReceipts: Map<String, Run> = emptyMap(),
    // Views of [deliveries] for the open session; maintained only by [withDeliveries].
    val runs: List<Run> = emptyList(),
    /** Sends that can wait in the dock: queued ones, and ones still submitting ([queued] picks). */
    val waiting: List<Run> = emptyList(),
    /** Runs whose delivery is unconfirmed; [uncertain] keeps the ones that still hold the conversation. */
    val unconfirmed: List<Run> = emptyList(),
    val status: NativeStatus? = null,
    /** Authoritative control snapshot. Null until hello or a `control` frame; the queue then falls back to [status]. */
    val control: SessionControlSnapshot? = null,
    val blockageActionPending: Boolean = false,
    val blockageActionKey: List<String>? = null,
    val blockageCompletedAction: List<String>? = null,
    /** Fences requests across a blockage changing away and back within the same session. */
    val blockageObservation: Long = 0L,
    val interaction: NativeInteraction? = null,
    /** HTTP observations expire on any dialog content or native-thread change, including A → B → A. */
    val interactionObservation: Long = 0L,
    val context: NativeContext? = null,
    val connection: RiffetConnectionState = RiffetConnectionState.Idle,
    val loaded: Boolean = false,
    val cachedAt: Long? = null,
    val history: NativeHistoryState? = null,
    /** Newer rows exist beyond the resident window, so its tail is not the conversation's latest. */
    val hasNewerHistory: Boolean = false,
    /** Advances when a page or a full row requested by the reader is published. */
    val transcriptRevision: Long = 0,
    /** An SSE reset invalidates readers immediately, before the new snapshot replaces the old rows. */
    val timelineReset: Long = 0,
    val loadingHistory: Boolean = false,
    val loadingNewerHistory: Boolean = false,
    val historyError: String? = null,
    val newerHistoryError: String? = null,
    /** Bumped whenever the older history paging state is replaced, so an overtaken page cannot clear the flag. */
    val historyRequest: Long = 0L,
    /** Bumped whenever the newer history paging state is replaced. */
    val newerHistoryRequest: Long = 0L,
    /** Automatic redials spent on the open session's history failing to sync. */
    val historyRetries: Int = 0,
    val send: ComposerSendState = ComposerSendState(),
    val stopRequestId: String? = null,
    /** Command ids whose POST has not answered yet: absent from a `runs` frame they are pending, not lost. */
    val inFlight: Set<String> = emptySet(),
    /** Queued runs a steer is converting; their rows are locked until the steer settles. */
    val steerSources: Set<String> = emptySet(),
    val subagents: List<StoredSubagent> = emptyList(),
    /** Activities whose stop was requested: shown as stopping until the server's own state says otherwise. */
    val stoppingActivities: Set<String> = emptySet(),
) {
    val stopInProgress: Boolean
        get() = send.interrupting || stopRequestId != null || control?.stops?.any { it.state == "pending" } == true

    fun composerState(): ComposerSendState = send.copy(interrupting = stopInProgress)

    fun toOpenSession(): OpenSessionState = OpenSessionState(
        sessionId = sessionId,
        selected = selected,
        interaction = interaction,
        queued = queued,
        uncertain = uncertain,
        runs = runs,
        // The rate changes many times a second; it has its own flow.
        status = if (status?.outputRate != null) status.copy(outputRate = null) else status,
        control = control?.let { snapshot -> if (snapshot.outputRate != null) snapshot.copy(outputRate = null) else snapshot },
        working = isWorking(),
        blockageActionPending = blockageActionPending,
        connection = connection,
        epoch = epoch,
        loaded = loaded,
        sendState = composerState(),
        canStopStartingRun = startingStopRun() != null,
        history = history,
        loadingHistory = loadingHistory,
        historyError = historyError,
        cachedAt = cachedAt,
        context = context,
        subagents = subagents,
    )

    fun toInteractionState(): SessionInteractionState {
        val phase = status?.phase
        val waiting = interaction != null || sessionIsWaiting(phase, selected?.state)
        return SessionInteractionState(sessionId, interaction, phase, waiting)
    }

    /** The live control snapshot owns the foreground. Older servers fall back to status, runs and rows. */
    fun isWorking(): Boolean {
        if (control != null && connection is RiffetConnectionState.Live) {
            return control.activeTurn != null || control.interaction != null || status?.phase == NativeStatusPhase.ATTENTION
        }
        val phaseWorking = status?.let { it.phase == NativeStatusPhase.BUSY || it.phase == NativeStatusPhase.ATTENTION }
            ?: (selected?.state == SessionState.RUNNING || selected?.state == SessionState.WAITING || selected?.state == SessionState.CANCELLING)
        if (phaseWorking) return true
        val phase = status?.phase
        val connectionFailed = status?.connection?.state == "failed" || status?.connection?.state == "conflict"
        if (connectionFailed) return false
        val preBusyPhase = phase == null || phase == NativeStatusPhase.STARTING || phase == NativeStatusPhase.OFFLINE
        val runObservedActive = runs.any { run ->
            run.isDelivered() && run.native?.timings?.get("busyAt") == null && (preBusyPhase || phase == NativeStatusPhase.IDLE)
        }
        if (runObservedActive) return true
        val latestUserIndex = timeline.indexOfLast { it is TimelineItem.User }
        val latestOutputIndex = timeline.indexOfLast { it !is TimelineItem.User && it !is TimelineItem.Activity }
        val latestUser = timeline.getOrNull(latestUserIndex) as? TimelineItem.User
        val latestOutput = timeline.getOrNull(latestOutputIndex)
        val latestUserRun = latestUser?.run
        // Turn keys as the timeline groups them (`timelineTurnKeys`), the same comparison `Model.kt` makes.
        val sameTurn = latestUser != null && latestOutput != null
            && timelineTurnKeys(timeline).let { keys -> keys[latestOutputIndex] == keys[latestUserIndex] }
        val turnOutputActive = latestOutputIndex > latestUserIndex && sameTurn && latestUserRun != null
            && latestUserRun.isOutputActive()
            && latestUserRun.native?.timings?.get("busyAt") == null
            && (preBusyPhase || latestUserRun.isQueuedState() || phase == NativeStatusPhase.IDLE)
        return turnOutputActive
    }

    /**
     * Unconfirmed sends that still hold the conversation. The server says whether one does (a steer whose
     * turn is over does not); a send whose answer this client lost ([HTTP_UNKNOWN]) is this client's own.
     */
    val uncertain: List<Run>
        get() {
            val queue = status?.queue ?: return unconfirmed
            if (queue.held?.reason == NativeQueueHoldReason.UNCONFIRMED) return unconfirmed
            val local = unconfirmed.filter { it.canRetry() }
            return if (local.size == unconfirmed.size) unconfirmed else local
        }

    /** Foreground stop the server allows. Null when no snapshot has arrived. */
    val canStop: Boolean? get() = control?.let { it.activeTurn?.canStop == true }

    /** Foreground steer the server allows. Null when no snapshot has arrived. */
    val canSteer: Boolean? get() = control?.let { it.activeTurn?.canSteer == true }

    /** Whether any queued entry may interrupt the foreground and send. Null when no snapshot has arrived. */
    val canSendNow: Boolean? get() = control?.capabilities?.canSendNow

    /** Actions for one queued entry. Null when no snapshot has arrived; empty when that entry is not queued. */
    fun actionsForQueued(runId: String, commandId: String = runId): List<String>? =
        control?.let { queuedActions(it, runId, commandId) }

    /**
     * The dock's messages ([messagePlace]). Where a send still submitting, or the one the server starts
     * next, goes depends on the server's queue answer (else on whether the session is working), so this
     * is read from [status] as well as [deliveries], not kept beside them.
     *
     * A [control] snapshot replaces that guess: only inbox entries with `placement == "queued"` are the
     * queue. A direct send (`sending`), including a new session's first message, never lands here.
     * A local copy still submitting stays in the dock only while a foreground turn or a hold would
     * queue it, and only until the inbox names it.
     */
    val queued: List<Run>
        get() = control?.let(::queuedFromControl) ?: queuedFromStatus()

    private fun queuedFromStatus(): List<Run> {
        if (waiting.isEmpty()) return waiting
        val queue = status?.queue
        val working = isWorking()
        if (working && queue == null) return waiting
        // [runs] is oldest first, inline receipts included: the first one held is the one the server
        // starts next. None while an earlier send is still on its way into the CLI.
        val starting = runs.any { it.isBeingDelivered() }
        val next = if (starting) null else runs.firstOrNull { inQueue(it) }
        val placed = waiting.filter { messagePlace(it, working, next = it === next, queue = queue) == MessagePlace.DOCK }
        return if (placed.size == waiting.size) waiting else placed
    }

    private fun queuedFromControl(snapshot: SessionControlSnapshot): List<Run> {
        val claimed = HashSet<String>()
        val queued = ArrayList<Run>()
        var inboxHasOccupyingMessage = false
        for (entry in snapshot.inbox) {
            if (entry.id.isNotEmpty()) claimed += entry.id
            if (entry.commandId.isNotEmpty()) claimed += entry.commandId
            val known = knownRunFor(entry)
            if (entry.kind == "message") {
                val occupying = known?.let { !it.isSteer() && it.standing()?.occupying == true }
                    ?: entry.standing.occupying
                if (occupying) inboxHasOccupyingMessage = true
            }
            if (entry.placement != "queued") continue
            // A fresher server RunUpsert or local settle can advance/cancel the run ahead of
            // SyncFrame.Control; never keep a dispatched or cancelled run stuck in the dock.
            // Conversely, an older `client-pending` placeholder (e.g. `unconfirmed` after a lost
            // HTTP response) must never hide a server-confirmed inbox entry.
            if (known != null && known.native?.fingerprint != "client-pending" && !canHoldQueuePlace(known)) continue
            val run = if (known != null && canHoldQueuePlace(known)) known else syntheticRunFor(entry)
            queued += run
            claimed += run.id
            if (run.commandId.isNotEmpty()) claimed += run.commandId
        }
        val sessionBlocked = snapshot.activeTurn != null || snapshot.held != null
        val waitingIds = waiting.mapTo(HashSet(waiting.size)) { it.id }
        var earlierOccupying = inboxHasOccupyingMessage
        val pending = ArrayList<Run>()
        for (run in runs) {
            val ordinary = !run.isSteer()
            val unlisted = run.id !in claimed && (run.commandId.isEmpty() || run.commandId !in claimed)
            if (unlisted && ordinary && run.id in waitingIds && canHoldQueuePlace(run)) {
                if (sessionBlocked || earlierOccupying) pending += run
            }
            if (ordinary && run.standing()?.occupying == true) earlierOccupying = true
        }
        return if (pending.isEmpty()) queued else queued + pending
    }

    private fun knownRunFor(entry: InboxEntry): Run? =
        runs.firstOrNull { run ->
            (entry.id.isNotEmpty() && (run.id == entry.id || run.commandId == entry.id)) ||
                (entry.commandId.isNotEmpty() && (run.commandId == entry.commandId || run.id == entry.commandId))
        }

    /** A dock-only copy when the server's inbox lists a queued entry before its Run frame arrives. */
    private fun syntheticRunFor(entry: InboxEntry): Run {
        val mode = selected?.mode ?: "default"
        return Run(
            id = entry.id,
            sessionId = sessionId.orEmpty(),
            commandId = entry.commandId,
            prompt = entry.prompt.text,
            state = when (entry.status) {
                "failed" -> RunState.FAILED
                "uncertain" -> RunState.INTERRUPTED
                else -> RunState.QUEUED
            },
            error = entry.error,
            errorRef = entry.errorRef,
            native = NativeRunDetails(
                standing = entry.standing,
                input = entry.prompt,
                contextSnapshots = entry.contextSnapshots,
                config = NativeRunConfig(model = selected?.model, mode = mode, approval = selected?.approval),
                fingerprint = "control-inbox",
                // older fields: removed with the contract fields
                delivery = when (entry.status) {
                    "preparing" -> NativeDeliveryState.PREPARING
                    "sending" -> NativeDeliveryState.DISPATCHING
                    "uncertain" -> NativeDeliveryState.UNCERTAIN
                    "failed" -> NativeDeliveryState.FAILED
                    else -> NativeDeliveryState.QUEUED
                },
                attempt = 0,
                diagnostic = entry.diagnostic,
                intent = if (entry.kind == "steer") "steer" else null,
                configRevision = selected?.configRevision ?: 0,
            ),
            createdAt = entry.createdAt,
            updatedAt = entry.updatedAt,
        )
    }

    /** The card and waiting strip share the same authority, whether observed through HTTP or SSE. */
    fun withInteraction(next: NativeInteraction?): StoreState {
        val phase = when {
            next != null -> NativeStatusPhase.ATTENTION
            status?.interaction != null && status.phase == NativeStatusPhase.ATTENTION && status.requiredAction == null ->
                if (runs.any { it.state == RunState.RUNNING }) NativeStatusPhase.BUSY else NativeStatusPhase.IDLE
            else -> status?.phase ?: NativeStatusPhase.IDLE
        }
        return copy(status = (status ?: NativeStatus(phase)).copy(phase = phase, interaction = next), interaction = next)
    }

    /** Paging state replaced wholesale: whatever page was in flight no longer belongs to it. */
    fun droppingHistory(next: NativeHistoryState?): StoreState =
        copy(
            history = next,
            hasNewerHistory = false,
            historyRequest = historyRequest + 1,
            newerHistoryRequest = newerHistoryRequest + 1,
            loadingHistory = false,
            loadingNewerHistory = false,
            historyError = null,
            newerHistoryError = null,
        )

    /** Keep the inbox and its actions while waiting for a new hello. Live progress expires with the stream. */
    fun withoutLiveStatus(): StoreState {
        val snapshot = control
        val turn = snapshot?.activeTurn
        val retryDetail = turn?.progress?.retryDetail
        val nextStatus = status?.withoutLiveDetails(retryDetail)
        val nextControl = if (snapshot != null && turn?.progress != null) {
            val next = snapshot.copy(activeTurn = turn.copy(progress = null))
            if (snapshot.noticeLevel == "warning" && retryDetail != null && snapshot.notice == retryDetail) {
                next.copy(notice = null, noticeLevel = null)
            } else next
        } else snapshot
        return if (nextStatus === status && nextControl === snapshot) this else copy(status = nextStatus, control = nextControl)
    }

    /* ---- delivery table ---- */

    /** Replaces the table and re-derives the run views of the open session. */
    fun withDeliveries(next: Map<String, Delivery>): StoreState {
        // A created session's first prompt is tracked by its receipt: it follows the newest copy in the
        // table, stays (inline) when a `runs` snapshot does not list it yet, and is released once
        // observed or settled, when it can no longer be a waiting input. An unsettled unknown delivery
        // stays tracked so a same-request retry remains inline.
        val staged = LinkedHashMap(next)
        val receipts = LinkedHashMap<String, Run>()
        createdReceipts.forEach { (id, receipt) ->
            val latest = staged[receipt.key()]?.run ?: receipt
            if (!latest.settled()) {
                receipts[id] = latest
                staged[receipt.key()] = Delivery(latest, inline = true)
            }
        }
        val tracked = receipts.values.mapTo(HashSet()) { it.key() }
        val table = staged.mapValues { (key, delivery) -> if (delivery.inline && key !in tracked) delivery.copy(inline = false) else delivery }
        val open = sessionId
        val mine = table.values.filter { it.run.sessionId == open }
        val sorted = mine.sortedBy { it.run.createdAt }
        val runs = sorted.map { it.run }
        // Everything that goes to the dock while the session works; [queued] narrows it when idle.
        val waiting = sorted.filter { !it.inline && messagePlace(it.run, sessionWorking = true) == MessagePlace.DOCK }.map { it.run }
        val unconfirmed = runs.filter { it.holdsUnconfirmed() }
        return copy(
            deliveries = table,
            createdReceipts = if (receipts == createdReceipts) createdReceipts else receipts,
            runs = if (runs == this.runs) this.runs else runs,
            waiting = if (waiting == this.waiting) this.waiting else waiting,
            unconfirmed = if (unconfirmed == this.unconfirmed) this.unconfirmed else unconfirmed,
        )
    }

    /** Server receipts outrank local placeholders; timestamps order updates within either source. */
    fun upsertRun(incoming: Run): StoreState {
        val key = incoming.key()
        val existing = deliveries[key]
        val existingLocal = existing?.run?.native?.fingerprint == "client-pending"
        val incomingLocal = incoming.native?.fingerprint == "client-pending"
        val run = when {
            existing == null -> incoming
            existingLocal != incomingLocal -> if (existingLocal) incoming else existing.run
            existing.run.updatedAt > incoming.updatedAt -> existing.run
            else -> incoming
        }
        return withDeliveries(deliveries + (key to Delivery(run, existing?.inline == true)))
    }

    fun removeCommand(commandId: String): StoreState =
        if (commandId !in deliveries) this
        else copy(createdReceipts = createdReceipts.filterValues { it.key() != commandId }).withDeliveries(deliveries - commandId)

    /** A full `runs` snapshot for the open session, plus the outbox entries the server has not receipted. */
    fun withServerRuns(snapshot: List<Run>, entries: List<OutboxEntry>): StoreState {
        val open = sessionId ?: return this
        val next = LinkedHashMap<String, Delivery>()
        deliveries.forEach { (key, delivery) -> if (delivery.run.sessionId != open) next[key] = delivery }
        snapshot.forEach { next[it.key()] = Delivery(it, deliveries[it.key()]?.inline == true) }
        val session = selected
        if (session != null) entries.forEach { entry ->
            val run = optimisticRun(session, entry, uncertain = entry.body.commandId !in inFlight)
            next[run.key()] = Delivery(run, deliveries[run.key()]?.inline == true)
        }
        return withDeliveries(next)
    }

    /** A queued message a steer has taken over stops being queued. */
    fun settleQueuedSource(sourceRunId: String?): StoreState {
        if (sourceRunId == null) return this
        return mapRuns { run ->
            val native = run.native
            if (run.id == sourceRunId && native != null && run.isWaiting()) run.copy(
                // older fields: removed with the contract fields
                state = RunState.CANCELLED,
                native = native.copy(standing = replacedStanding(run.isSteer()), delivery = NativeDeliveryState.CANCELLED, stage = "steer_replaced"),
            ) else run
        }
    }

    fun mapRuns(transform: (Run) -> Run): StoreState =
        withDeliveries(deliveries.mapValues { (_, delivery) -> transform(delivery.run).let { if (it === delivery.run) delivery else delivery.copy(run = it) } })

    /** Leaving the open session: its tracked sends go with it, except a created session's first prompt. */
    fun withoutOpenDeliveries(): StoreState = withDeliveries(deliveries.filterValues { it.inline })
}

/**
 * One tracked send, keyed by command id. Server runs, the client's own outbox placeholders and a
 * created session's receipt are the same row at different moments, so they share one table instead of
 * three parallel collections.
 *
 * [inline] marks the first prompt of a session just created: it belongs in the transcript while the
 * session starts up, not in the queue strip.
 */
internal data class Delivery(val run: Run, val inline: Boolean = false) {
    val phase: DeliveryPhase
        get() = when {
            run.isRejectedLocally() -> DeliveryPhase.REJECTED
            run.canRetry() || run.standing()?.status?.isUncertain == true -> DeliveryPhase.UNCERTAIN
            run.isSubmitting() -> DeliveryPhase.PENDING
            else -> DeliveryPhase.ACCEPTED
        }
}

/** Where a tracked send stands: sent locally, awaiting the POST, result unknown, refused, or receipted. */
internal enum class DeliveryPhase { PENDING, UNCERTAIN, REJECTED, ACCEPTED }

internal fun Run.key(): String = commandId.ifBlank { id }

internal fun Run.settled(): Boolean = isSettled()

/**
 * The single writer of [StoreState]. `MutableStateFlow.update` is a compare-and-set loop, so every
 * transition is applied to the latest value in turn: writers from the stream collector, HTTP answers
 * and user actions can never interleave inside one another's read-modify-write.
 */
internal class StateStore {
    val state = MutableStateFlow(StoreState())

    val value: StoreState get() = state.value

    // Keep HTTP's fence at the single writer, not in individual stream/list branches: selecting an
    // already-open session, polling its metadata and HTTP/SSE interaction updates all pass here.
    // A same-content hello/redraw is deliberately not a new observation. Generation/reset frames
    // explicitly bump the same counter, without replacing the dial that owns the live SSE callbacks.
    private fun observed(before: StoreState, next: StoreState): StoreState {
        val cleared = before.epoch != next.epoch || before.control?.blockage?.id != next.control?.blockage?.id
        val blockageObservation = maxOf(before.blockageObservation, next.blockageObservation) +
            if (before.control?.blockage != next.control?.blockage) 1 else 0
        val scoped = if (cleared) next.copy(blockageActionPending = false, blockageActionKey = null,
            blockageCompletedAction = null, blockageObservation = blockageObservation)
            else if (next.blockageObservation == blockageObservation) next else next.copy(blockageObservation = blockageObservation)
        val changed = before.interaction != next.interaction ||
            before.selected?.nativeSessionId != next.selected?.nativeSessionId
        val observation = maxOf(before.interactionObservation, next.interactionObservation) + if (changed) 1 else 0
        return if (scoped.interactionObservation == observation) scoped else scoped.copy(interactionObservation = observation)
    }

    fun update(transform: (StoreState) -> StoreState) = state.update { observed(it, transform(it)) }

    /** Applies [transform] unless the conversation moved on from [epoch]; false means it was dropped. */
    fun reduce(epoch: Int, transform: (StoreState) -> StoreState): Boolean {
        var applied = false
        state.update { current ->
            applied = current.epoch == epoch
            if (applied) observed(current, transform(current)) else current
        }
        return applied
    }

    /** Applies [transform] unless the subscription [dial] was replaced; false means it was dropped. */
    fun reduceDial(dial: Int, transform: (StoreState) -> StoreState): Boolean {
        var applied = false
        state.update { current ->
            applied = current.dial == dial
            if (applied) observed(current, transform(current)) else current
        }
        return applied
    }

    /** Like [update], but [transform] may refuse by returning null; false means it refused. */
    fun tryUpdate(transform: (StoreState) -> StoreState?): Boolean {
        var applied = false
        state.update { current ->
            val next = transform(current)
            applied = next != null
            next?.let { observed(current, it) } ?: current
        }
        return applied
    }

    /** Folds a newer server copy of the open session into [StoreState.selected]. */
    fun replaceSelected(session: Session) = update { if (it.selected?.id == session.id) it.copy(selected = session) else it }

    /** A created session's first prompt belongs in the transcript, not the queue, while it starts. */
    fun addCreated(run: Run) = update {
        it.copy(createdReceipts = it.createdReceipts + (run.sessionId to run))
            .withDeliveries(it.deliveries + (run.key() to Delivery(run, inline = true)))
    }

    /** The composer's lines and flags belong to one conversation: a write from a closed one is dropped. */
    fun updateSend(epoch: Int, transform: (ComposerSendState) -> ComposerSendState) =
        reduce(epoch) { it.copy(send = transform(it.send)) }

    fun setInFlight(commandId: String, inFlight: Boolean) =
        update { it.copy(inFlight = if (inFlight) it.inFlight + commandId else it.inFlight - commandId) }
}

/** See [SessionStore.openedTimeline]. The rows compare by reference, as [SessionStore.timeline] does. */
class OpenedTimeline(
    val sessionId: String?,
    val loaded: Boolean,
    val timeline: List<TimelineItem>,
    val transcriptRevision: Long,
    val hasNewerHistory: Boolean,
    internal val epoch: Int = 0,
) {
    override fun equals(other: Any?): Boolean = other is OpenedTimeline && other.epoch == epoch && other.sessionId == sessionId &&
        other.loaded == loaded && other.timeline === timeline && other.transcriptRevision == transcriptRevision &&
        other.hasNewerHistory == hasNewerHistory

    override fun hashCode(): Int = (sessionId.hashCode() * 31 + loaded.hashCode()) * 31 + timeline.size
}

/**
 * Every store-owned input [riffet.ui.timeline.TimelinePresenter] reads, projected from one atomic
 * [StoreState] snapshot so `timeline`, `queued`, `working`, and `status` never tear across `combine()`.
 */
internal data class PresenterSnapshot(
    val opened: OpenedTimeline,
    val queuedRunIds: Set<String>,
    val queuedKeys: Set<String>,
    val working: Boolean,
    val activeTurnId: String?,
    val subagents: List<StoredSubagent>,
    val activity: NativeActivitySummary?,
    val stopping: Set<String>,
    val goal: SessionGoal?,
) {
    companion object {
        fun from(state: StoreState): PresenterSnapshot {
            val queued = state.queued
            val queuedRunIds = if (queued.isEmpty()) emptySet() else queued.mapTo(HashSet(queued.size)) { it.id }
            val queuedKeys = if (queued.isEmpty()) emptySet() else queued.mapTo(HashSet(queued.size), ::userRowKey)
            return PresenterSnapshot(
                opened = OpenedTimeline(state.selected?.id, state.loaded, state.timeline, state.transcriptRevision, state.hasNewerHistory, state.epoch),
                queuedRunIds = queuedRunIds,
                queuedKeys = queuedKeys,
                working = state.isWorking(),
                activeTurnId = state.status?.activeTurnId,
                subagents = state.subagents,
                activity = state.status?.activity,
                stopping = state.stoppingActivities,
                goal = state.selected?.goal,
            )
        }
    }
}

/**
 * A [StateFlow] that is a pure projection of [source]: reading it never lags behind the source, which
 * a `stateIn` copy would whenever its collector had not run yet. Equal consecutive projections are
 * not re-emitted ([sameRef] compares by identity, for the transcript's large lists).
 */
@OptIn(ExperimentalForInheritanceCoroutinesApi::class)
internal class Projection<S, T>(
    private val source: StateFlow<S>,
    private val sameRef: Boolean = false,
    private val project: (S) -> T,
) : StateFlow<T> {
    override val value: T get() = project(source.value)
    override val replayCache: List<T> get() = listOf(value)

    override suspend fun collect(collector: FlowCollector<T>): Nothing {
        var started = false
        var last: T? = null
        source.collect { snapshot ->
            val next = project(snapshot)
            val same = started && (if (sameRef) last === next else last == next)
            if (!same) {
                started = true
                last = next
                collector.emit(next)
            }
        }
    }
}

/** Remove live data and the warning that matches a verified retry on the same turn. */
internal fun NativeStatus.withoutLiveDetails(retryDetail: String? = null): NativeStatus {
    // A status frame may arrive before the control snapshot. Its native turn identity can verify
    // the retry warning in that frame.
    val rawRetryDetail = turnProgress?.takeIf { it.kind == "retrying" && it.turnId == activeTurn?.turnId }?.detail
    val retryNotice = noticeLevel == "warning" && !notice.isNullOrBlank() && (notice == retryDetail || notice == rawRetryDetail)
    if (outputRate == null && activeTurn == null && runtimeControl == null && turnProgress == null && !retryNotice) return this
    return copy(
        outputRate = null,
        activeTurn = null,
        runtimeControl = null,
        turnProgress = null,
        notice = if (retryNotice) null else notice,
        noticeLevel = if (retryNotice) null else noticeLevel,
    )
}
