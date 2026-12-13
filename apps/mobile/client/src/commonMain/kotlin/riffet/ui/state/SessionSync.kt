package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import riffet.cache.CachedTimeline
import riffet.cache.MAIN_LANE
import riffet.cache.SyncWindow
import riffet.cache.TimelineCache
import riffet.contracts.NativeActivity
import riffet.i18n.L10n
import riffet.contracts.NativeHistoryState
import riffet.contracts.Run
import riffet.contracts.RunMetrics
import riffet.contracts.Session
import riffet.contracts.SessionControlSnapshot
import riffet.contracts.SyncFrame
import riffet.contracts.SyncLane
import riffet.contracts.SessionOutputsSummary
import riffet.contracts.SyncOutline
import riffet.contracts.TimelinePage
import riffet.contracts.TimelineRow
import riffet.contracts.TurnOutlineV3
import riffet.core.isActive
import riffet.core.TimelineItem
import riffet.core.timelineItem
import riffet.core.userRowKey
import riffet.shared.AppLog
import riffet.shared.HEARTBEAT
import riffet.shared.StreamConnection
import riffet.shared.SyncRejectedException
import riffet.shared.SyncServerTooOldException
import riffet.shared.TimelineAnchor
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.rejectsDevice
import riffet.shared.serverSpeaksSync
import riffet.shared.sessionBlob
import riffet.shared.syncStream
import riffet.shared.syncTimeline
import riffet.ui.composer.OutboxEntry

/** The open conversation's turns as hello and `outline` frames report them, oldest first. */
data class SyncOutlineState(val turnCount: Long, val turns: List<TurnOutlineV3>)

/** A subagent's lane as its page draws it; see [SessionStore.lane]. */
data class LaneView(
    val toolCallId: String,
    val items: List<TimelineItem> = emptyList(),
    /** The lane's first snapshot (or delta) has arrived; an empty lane can be real. */
    val loaded: Boolean = false,
    val hasBefore: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    val transcriptRevision: Long = 0,
)

/** What [SessionSync] needs of the store around it. */
internal class SyncHooks(
    val pendingEntries: suspend (List<Run>) -> List<OutboxEntry>,
    val upsertEntries: suspend (Run) -> Unit,
    val applySession: (Session) -> Unit,
    val signedOut: () -> Unit,
    val unauthenticated: StateFlow<Boolean>,
    val liveMetrics: MutableStateFlow<Map<String, RunMetrics>>,
    /** The session's activity stamp in the list, stored with its rows so prefetch can skip it. */
    val activityStamp: (String) -> String?,
    /** The server answered that the conversation is deleted (410 `SESSION_DELETED`). */
    val deleted: (String) -> Unit = {},
    /** A different conversation was opened, or the open one was dropped: find-in-conversation ends. */
    val conversationChanged: () -> Unit = {},
    /** The stream is being served: the server is there ([ServerReachability.reached]). */
    val reached: () -> Unit = {},
    /** The stream lost its connection and is dialling again ([ServerReachability.failed]). */
    val failed: () -> Unit = {},
    val observeStops: suspend (String, SessionControlSnapshot?, Boolean) -> Unit = { _, _, _ -> },
)

/**
 * Sync protocol v3 for a [SessionStore] (docs/SYNC-V3.md): the open conversation's lane stream, its
 * window of rows, paging, jumps and truncated rows, the device copy, and subagent lanes.
 *
 * ## What it writes
 *
 * The same [StoreState] the v2 stream writes, so every public flow of the store, and with them the
 * Swift and Compose screens, stay as they are: the timeline is built from the window's rows
 * ([timelineItem]), with each user row's Run attached by `runId`, and the outbox's sends that have
 * no row yet drawn after them under the same key the server's row will have. Control state (status,
 * interaction, runs, context, and the session control snapshot) comes only from hello and the control
 * frames. History paging is reported as a [NativeHistoryState] whose cursor is the oldest row's `pos`.
 *
 * ## The window
 *
 * At most [window] rows and bytes are held. Live growth lets the oldest go (they can be paged back);
 * paging up past the cap lets the newest go, and the window is then away from the head
 * ([RowWindow.hasAfter]): rows the stream adds past its end are not taken until [loadNewer] or
 * [jumpToLatest] comes back. The device copy is the window; it is not resumable while away.
 */
internal class SessionSync(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    private val background: CoroutineContext,
    private val core: StateStore,
    private val cache: TimelineCache?,
    private val window: SyncWindow,
    private val hooks: SyncHooks,
) {
    private var main: MainLane? = null
    private var streamJob: Job? = null
    private var currentDial: SyncDial? = null
    private var connectionJob: Job? = null
    private var pageJob: Job? = null
    private var saveJob: Job? = null
    private var healthChecked = false

    /** Serialises every change to a lane's window and every timeline built from it. */
    private val lock = Mutex()

    private val _serverTooOld = MutableStateFlow(false)
    val serverTooOld: StateFlow<Boolean> = _serverTooOld.asStateFlow()

    private val _outline = MutableStateFlow<SyncOutlineState?>(null)
    val outline: StateFlow<SyncOutlineState?> = _outline.asStateFlow()

    private val _outputs = MutableStateFlow<SessionOutputsSummary?>(null)
    val outputs: StateFlow<SessionOutputsSummary?> = _outputs.asStateFlow()

    private val _head = MutableStateFlow(0L)

    /** The lane seq the main window is current to; it moves as the stream adds rows (find re-asks on it). */
    val head: StateFlow<Long> = _head.asStateFlow()

    private val _truncated = MutableStateFlow<Map<String, Long>>(emptyMap())

    /** Rows whose text is a preview, by key, with the full row's size; [expandRow] fetches one. */
    val truncated: StateFlow<Map<String, Long>> = _truncated.asStateFlow()

    private val _liveActivities = MutableStateFlow<List<NativeActivity>>(emptyList())

    /** The conversation's activities still in progress, including ones outside the window. */
    val liveActivities: StateFlow<List<NativeActivity>> = _liveActivities.asStateFlow()

    private val lanes = HashMap<String, ChildLane>()
    private val lanesLock = Mutex()
    private var historyLane: ChildLane? = null
    private val _loadingLane = MutableStateFlow<String?>(null)
    val loadingLane: StateFlow<String?> = _loadingLane.asStateFlow()
    private val _laneError = MutableStateFlow<String?>(null)
    val laneError: StateFlow<String?> = _laneError.asStateFlow()

    /** Whether [sessionId]'s stream is the one running. */
    fun streaming(sessionId: String): Boolean = main?.sessionId == sessionId && streamJob?.isActive == true

    /* ---- open, dial, frames ---- */

    /** Opens [sessionId] (or redials it when it is the open one): the device copy first, then the stream. */
    fun open(sessionId: String, session: Session?) {
        val before = core.value
        val held = main
        val redial = before.sessionId == sessionId && held?.sessionId == sessionId
        stopStream()
        pageJob?.cancel()
        pageJob = null
        if (!redial) {
            val heldSynced = before.cachedAt == null
            held?.let { previous -> scope.launch { write(previous, heldSynced) } }
            main = MainLane(sessionId, window)
            hooks.conversationChanged()
            releaseLanes()
            _outline.value = null
            _outputs.value = null
            _truncated.value = emptyMap()
            _liveActivities.value = emptyList()
            hooks.liveMetrics.value = emptyMap()
        }
        val lane = main ?: return
        var token = 0
        core.update { state ->
            token = state.dial + 1
            val opened = state.copy(dial = token, sessionId = sessionId, connection = RiffetConnectionState.Connecting, historyRetries = 0).withoutLiveStatus()
            if (redial) {
                if (session != null) opened.copy(selected = session, context = measuredContext(session, sessionId, opened.context)) else opened
            } else {
                opened.copy(
                    epoch = state.epoch + 1,
                    selected = session,
                    timeline = emptyList(),
                    loaded = false,
                    cachedAt = null,
                    status = null,
                    interaction = null,
                    control = null,
                    context = measuredContext(session, sessionId, null),
                    subagents = emptyList(),
                    stoppingActivities = emptySet(),
                    send = ComposerSendState(),
                    steerSources = emptySet(),
                ).droppingHistory(null).withoutOpenDeliveries()
            }
        }
        log("sync open $sessionId token=$token redial=$redial")
        if (!redial) OpenTrace.begin()
        // A cold link can arrive inside Main.immediate's event loop. Dispatch its disk
        // read before composing the window. Register from inside so synchronous re-entry
        // cannot replace a newer subscription with the older launch's return value.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            coroutineContext.ensureActive()
            if (core.value.dial != token || main !== lane) return@launch
            streamJob = coroutineContext[Job]
            val first = if (lane.restored) null else {
                traceAsyncBegin("riffet.open.restore", token)
                try {
                    restoreAndPublish(token, lane)
                } finally {
                    traceAsyncEnd("riffet.open.restore", token)
                }
            }
            try {
                if (core.value.dial == token && main === lane) run(token, lane, first)
            } finally {
                // Auth or a protocol rejection can stop the lane before its queue is read.
                first?.cancel()
            }
        }
    }

    /** Stops the stream and keeps the window, e.g. while the app is in the background. */
    fun pause() {
        stopStream()
        pageJob?.cancel()
        pageJob = null
    }

    /** The pairing screen can cover a still-collected child. Keep its last view, stop its work. */
    fun signedOut() {
        pause()
        releaseLanes(includeCurrent = true)
    }

    /** [SessionStore.clear]: no stream, lane or write of this conversation outlives it. */
    fun clear() {
        pause()
        saveJob?.cancel()
        saveJob = null
        main = null
        hooks.conversationChanged()
        releaseLanes()
        _outline.value = null
        _outputs.value = null
        _truncated.value = emptyMap()
        _liveActivities.value = emptyList()
    }

    /** Skip only the current transport backoff. A dial already on the wire keeps its queue. */
    fun wake() {
        currentDial?.wake()
        scope.launch { lanesLock.withLock { lanes.values.forEach { it.currentDial?.wake() } } }
    }

    private fun stopStream() {
        currentDial = null
        streamJob?.cancel()
        streamJob = null
        connectionJob?.cancel()
        connectionJob = null
    }

    /** Once the restored window gives us a cursor, the same bounded producer can
     * start reading while the owner is busy. Only the owner can consume its frames,
     * and only after publishing any local prompt, outbox or cached conversation. */
    private suspend fun CoroutineScope.restoreAndPublish(token: Int, lane: MainLane): SyncDial? {
        val owner = currentCoroutineContext().minusKey(Job)
        val subscription = this
        return withContext(background) {
            val stored = try {
                cache?.loadOpening(lane.sessionId, background)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
            lock.withLock {
                currentCoroutineContext().ensureActive()
                if (core.value.dial != token) return@withLock null
                if (stored != null) traced("riffet.sync.restore") { lane.rows.restore(stored) }
                // On a hit, publish the resident conversation before competing with a live update.
                val first = if (stored != null || hooks.unauthenticated.value || _serverTooOld.value) null
                    else SyncDial(subscription, api.syncStream(lane.sessionId, MAIN_LANE, window, lane.rows.applied), background)
                val built = buildLocked(lane)
                withContext(owner) {
                    lane.restored = true
                    commitLocked(token, lane, built, stored = stored)
                }
                first
            }
        }
    }

    /** The stream of [lane], until it is replaced or ends for good. */
    private suspend fun CoroutineScope.run(token: Int, lane: MainLane, first: SyncDial?) {
        if (hooks.unauthenticated.value) {
            core.reduceDial(token) { it.withoutLiveStatus().copy(connection = RiffetConnectionState.Failed(UNAUTHENTICATED_REASON)) }
            return
        }
        if (_serverTooOld.value) return tooOld(token)
        checkHealth()
        try {
            // A consumer that falls `STREAM_QUEUE_FRAMES` behind drops what is queued and dials again
            // from the lane seq it has applied (docs/guide/performance.md §3.2); the server answers with
            // a delta or a snapshot, as after any reconnect.
            redialOnOverflow { redial ->
                val dial = if (!redial && first != null) first else {
                    val cursor = lock.withLock {
                        if (lane.pendingPublication) publishLocked(token, lane)
                        lane.rows.applied
                    }
                    if (redial) log("sync overflow ${lane.sessionId} resuming from $cursor")
                    SyncDial(this, api.syncStream(lane.sessionId, MAIN_LANE, window, cursor), background)
                }
                connectionJob?.cancel()
                connectionJob = scope.launch {
                    // A redial after an overflow is not a lost connection: the lane stays as it was until the new one is live.
                    val states = if (redial) dial.connection.dropWhile { it is StreamConnection.Connecting } else dial.connection
                    states.collect { state ->
                        core.reduceDial(token) { current ->
                            val next = current.copy(
                                connection = when (state) {
                                    is StreamConnection.Connecting -> RiffetConnectionState.Connecting
                                    is StreamConnection.Live -> RiffetConnectionState.Live
                                    is StreamConnection.Reconnecting -> RiffetConnectionState.Reconnecting
                                },
                            )
                            if (state !is StreamConnection.Live) next.withoutLiveStatus() else next
                        }
                        // Recovery can synchronously wake the store. Publish the state first.
                        when (state) {
                            is StreamConnection.Live -> hooks.reached()
                            is StreamConnection.Reconnecting -> hooks.failed()
                            is StreamConnection.Connecting -> Unit
                        }
                    }
                }
                currentDial = dial
                val overflowed = try {
                    dial.consume(onMetrics = { updates ->
                        if (core.value.dial == token && main === lane) {
                            hooks.liveMetrics.update { held ->
                                if (updates.all { (key, value) -> held[key] == value }) held else held + updates
                            }
                        }
                    }) { handle(token, lane, it) }
                } finally {
                    if (currentDial === dial) currentDial = null
                }
                if (overflowed) core.reduceDial(token) { it.withoutLiveStatus() }
                overflowed
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            if (core.value.dial != token || main !== lane) return
            log("sync failed ${lane.sessionId} ${error::class.simpleName}: ${error.message}")
            connectionJob?.cancel()
            // Deleted (here or on another device): the page closes rather than offering a retry.
            if (error is SyncRejectedException && error.code == SESSION_DELETED_CODE) { hooks.deleted(lane.sessionId); return }
            when {
                error.rejectsDevice() -> hooks.signedOut()
                error is SyncServerTooOldException -> tooOld(token)
                else -> core.reduceDial(token) {
                    it.withoutLiveStatus().copy(connection = RiffetConnectionState.Failed(syncFailureText(error)))
                }
            }
        }
    }

    /** Once per store: a server whose `/health` reports an older protocol is too old, whatever its routes say. */
    private fun checkHealth() {
        if (healthChecked) return
        healthChecked = true
        scope.launch {
            if (api.serverSpeaksSync() == false) {
                stopStream()
                tooOld(core.value.dial)
            }
        }
    }

    private fun tooOld(token: Int) {
        _serverTooOld.value = true
        core.reduceDial(token) { it.withoutLiveStatus().copy(connection = RiffetConnectionState.Failed(SERVER_TOO_OLD_REASON)) }
    }

    private suspend fun handle(token: Int, lane: MainLane, frame: SyncFrame) {
        if (core.value.dial != token || main !== lane) return
        AppLog.detail("store") { "sync frame ${describe(frame)}" }
        when (frame) {
            is SyncFrame.Hello -> {
                // The window/history can still show the previous generation until the snapshot
                // arrives. Remember the control generation at hello, not at that later publication,
                // so repeated identical hellos do not abandon a POST in flight.
                val generationChanged = lane.interactionGeneration != frame.generation
                lane.interactionGeneration = frame.generation
                hooks.applySession(frame.session)
                val entries = hooks.pendingEntries(frame.runs)
                if (core.value.dial != token || main !== lane) return
                // Rebuild the timeline atomically with Hello's runs and control snapshot so queued
                // rows and user-row Run links are never out of phase with StoreState.queued.
                val deltaCaughtUp = lock.withLock {
                    if (core.value.dial != token || main !== lane) return@withLock false
                    val caughtUp = lane.rows.hello(frame)
                    val built = withContext(background) {
                        val state = core.value
                        val nextRuns = state.withServerRuns(frame.runs, entries).runs
                        val receiptKey = state.createdReceipts[lane.sessionId]?.let(::userRowKey)
                        traced("riffet.sync.build") { lane.build(nextRuns, receiptKey) }
                    }
                    if (core.value.dial != token || main !== lane) return@withLock false
                    lane.pendingPublication = false
                    if (_truncated.value != built.truncated) _truncated.value = built.truncated
                    _head.value = lane.rows.applied?.seq ?: 0L
                    core.reduceDial(token) { state ->
                        val withRuns = state.withServerRuns(frame.runs, entries)
                        val next = if (withRuns.history?.generation != built.history?.generation) withRuns.droppingHistory(built.history) else withRuns.copy(history = built.history)
                        next.copy(
                            timeline = built.timeline.reuseIfUnchanged(state.timeline),
                            hasNewerHistory = built.hasAfter,
                            loaded = next.loaded || built.history != null || (next.createdReceipts.containsKey(next.sessionId ?: "") && built.timeline.isNotEmpty()),
                            subagents = if (built.subagents == next.subagents) next.subagents else built.subagents,
                            interactionObservation = next.interactionObservation + if (generationChanged) 1 else 0,
                            status = frame.status.copy(interaction = frame.interaction),
                            interaction = frame.interaction,
                            // A hello starts the revision over: adopt this snapshot even when its revision
                            // is lower than the one the previous stream held, and clear it when absent.
                            control = frame.control,
                            context = frame.context?.let { measuredContext(next.selected, next.sessionId, it) } ?: next.context,
                        )
                    }
                    caughtUp
                }
                hooks.observeStops(lane.sessionId, frame.control, true)
                if (core.value.dial != token || main !== lane) return
                pruneMetrics(frame.runs)
                _liveActivities.value = frame.activities
                _outline.value = SyncOutlineState(frame.outline.turnCount, frame.outline.turns)
                _outputs.value = frame.outputs
                if (deltaCaughtUp) caughtUp(token, lane)
            }
            is SyncFrame.Snapshot -> {
                lock.withLock {
                    val built = withContext(background) {
                        if (lane.rows.snapshot(frame)) buildReceived(lane) else null
                    } ?: return
                    commitLocked(token, lane, built)
                }
                caughtUp(token, lane)
            }
            is SyncFrame.Rows -> {
                frame.upserts.filter { (it.body as? TimelineRow.Body.Assistant)?.phase == TimelineRow.Phase.FINAL_ANSWER }.forEach { row ->
                    log("sync final answer ${lane.sessionId} seq=${row.seq} chars=${(row.body as TimelineRow.Body.Assistant).text.length}")
                }
                lock.withLock {
                    val built = withContext(background) {
                        if (lane.rows.rows(frame)) buildReceived(lane) else null
                    }
                    if (built != null) commitLocked(token, lane, built)
                    if (lane.rows.caughtUp && core.value.cachedAt != null) caughtUp(token, lane)
                    else if (built != null) scheduleSave(lane)
                }
            }
            is SyncFrame.Reset -> {
                // Reset invalidates an observation even if the generation or dialog contents repeat.
                // Keep epoch/dial untouched: this stream must continue accepting the following frames.
                lane.interactionGeneration = frame.generation
                core.reduceDial(token) { it.copy(interactionObservation = it.interactionObservation + 1) }
                // The rows on screen stay until the snapshot replaces them; nothing stored of the old generation can be resumed.
                lock.withLock { lane.rows.reset() }
                cache?.let { stored -> scope.launch { runCatching { stored.forget(lane.sessionId) } } }
            }
            is SyncFrame.Status -> core.reduceDial(token) { state ->
                val status = if (state.connection is RiffetConnectionState.Live) frame.status else frame.status.withoutLiveDetails()
                state.copy(status = status, interaction = status.interaction)
            }
            is SyncFrame.Interaction -> core.reduceDial(token) { it.withInteraction(frame.interaction) }
            is SyncFrame.Runs -> {
                val entries = hooks.pendingEntries(frame.runs)
                if (core.value.dial != token || main !== lane) return
                lock.withLock {
                    if (core.value.dial != token || main !== lane) return@withLock
                    val built = withContext(background) {
                        val state = core.value
                        val nextRuns = state.withServerRuns(frame.runs, entries).runs
                        val receiptKey = state.createdReceipts[lane.sessionId]?.let(::userRowKey)
                        traced("riffet.sync.build") { lane.build(nextRuns, receiptKey) }
                    }
                    if (core.value.dial != token || main !== lane) return@withLock
                    lane.pendingPublication = false
                    if (_truncated.value != built.truncated) _truncated.value = built.truncated
                    core.reduceDial(token) { state ->
                        state.withServerRuns(frame.runs, entries).copy(
                            timeline = built.timeline.reuseIfUnchanged(state.timeline),
                            subagents = if (built.subagents == state.subagents) state.subagents else built.subagents,
                        )
                    }
                }
                pruneMetrics(frame.runs)
            }
            is SyncFrame.RunUpsert -> {
                hooks.upsertEntries(frame.run)
                lock.withLock {
                    if (core.value.dial != token || main !== lane || frame.run.sessionId != core.value.sessionId) return@withLock
                    val built = withContext(background) {
                        val state = core.value
                        val nextRuns = state.upsertRun(frame.run).runs
                        val receiptKey = state.createdReceipts[lane.sessionId]?.let(::userRowKey)
                        traced("riffet.sync.build") { lane.build(nextRuns, receiptKey) }
                    }
                    if (core.value.dial != token || main !== lane) return@withLock
                    lane.pendingPublication = false
                    if (_truncated.value != built.truncated) _truncated.value = built.truncated
                    core.reduceDial(token) { state ->
                        if (frame.run.sessionId != state.sessionId) state
                        else state.upsertRun(frame.run).copy(
                            timeline = built.timeline.reuseIfUnchanged(state.timeline),
                            subagents = if (built.subagents == state.subagents) state.subagents else built.subagents,
                        )
                    }
                }
            }
            is SyncFrame.Activities -> _liveActivities.value = frame.live
            is SyncFrame.Outline -> _outline.update { held ->
                // A turn announced with no rows is gone (a queued message withdrawn or replaced).
                val changed = frame.turns.associateBy { it.turn }
                val kept = held?.turns.orEmpty().mapNotNull { turn -> changed[turn.turn].let { update -> if (update == null) turn else update.takeIf { it.rows > 0 } } }
                val known = held?.turns.orEmpty().mapTo(HashSet()) { it.turn }
                SyncOutlineState(frame.turnCount, (kept + frame.turns.filter { it.turn !in known && it.rows > 0 }).sortedBy { it.startPos })
            }
            is SyncFrame.Outputs -> _outputs.value = frame.outputs
            is SyncFrame.Context -> {
                core.reduceDial(token) { it.copy(context = measuredContext(it.selected, it.sessionId, frame.context)) }
                scheduleSave(lane)
            }
            is SyncFrame.Metrics -> Unit // Folded by SyncDial before the next ordered frame.
            is SyncFrame.SessionUpdate -> hooks.applySession(frame.session)
            is SyncFrame.Control -> {
                val previous = core.value.control?.stops
                core.reduceDial(token) { state ->
                    val held = state.control
                    if (held != null && frame.control.revision < held.revision) state else state.copy(control = frame.control)
                }
                val state = core.value
                if (state.dial == token && state.control === frame.control && previous != frame.control.stops) {
                    val id = state.stopRequestId
                    val missing = id != null && previous?.any { it.requestId == id && it.state == "pending" } == true &&
                        frame.control.stops?.none { it.requestId == id } == true
                    hooks.observeStops(lane.sessionId, frame.control, missing)
                }
            }
            is SyncFrame.Error, is SyncFrame.CaughtUp -> Unit
            is SyncFrame.Unknown -> if (frame.type == HEARTBEAT && lock.withLock { lane.rows.heartbeat() } && core.value.cachedAt != null) caughtUp(token, lane)
        }
    }

    /** The server has brought the window up to its head: it is no longer the stored copy. */
    private fun caughtUp(token: Int, lane: MainLane) {
        core.reduceDial(token) { it.copy(cachedAt = null, loaded = true, historyRetries = 0) }
        scheduleSave(lane)
    }

    private fun pruneMetrics(runs: List<Run>) {
        val live = runs.mapTo(HashSet()) { it.id }
        hooks.liveMetrics.update { metrics -> metrics.filterKeys { it in live || it.startsWith("native:") } }
    }

    /** Every change of the run list: a user row's Run, and the outbox rows, follow it. */
    fun runsChanged() {
        val lane = main ?: return
        scope.launch { publish(core.value.dial, lane) }
    }

    private suspend fun publish(token: Int, lane: MainLane) {
        lock.withLock {
            if (core.value.dial != token || main !== lane) return
            publishLocked(token, lane)
        }
    }

    /** Publishes the window while [lock] still protects any requested change to it. */
    private suspend fun publishLocked(token: Int, lane: MainLane, requested: Boolean = false) {
        val built = withContext(background) { buildLocked(lane) }
        commitLocked(token, lane, built, requested)
    }

    private fun buildReceived(lane: MainLane): LaneBuild {
        lane.pendingPublication = true
        return buildLocked(lane)
    }

    private fun buildLocked(lane: MainLane): LaneBuild {
        val state = core.value
        val receiptKey = state.createdReceipts[lane.sessionId]?.let(::userRowKey)
        return traced("riffet.sync.build") { lane.build(state.runs, receiptKey) }
    }

    private fun commitLocked(
        token: Int, lane: MainLane, built: LaneBuild, requested: Boolean = false, stored: CachedTimeline? = null,
    ) {
        if (core.value.dial != token || main !== lane) return
        lane.pendingPublication = false
        val meta = stored?.meta
        if (meta != null) {
            meta.outline?.let { _outline.value = SyncOutlineState(it.turnCount, it.turns) }
            log("sync restored ${lane.sessionId} rows=${stored.rows.size} seq=${meta.lastSeq} tailSeq=${stored.rows.lastOrNull()?.seq}")
        }
        if (_truncated.value != built.truncated) _truncated.value = built.truncated
        _head.value = lane.rows.applied?.seq ?: 0L
        core.reduceDial(token) { state ->
            val next = if (state.history?.generation != built.history?.generation) state.droppingHistory(built.history) else state.copy(history = built.history)
            next.copy(
                timeline = built.timeline.reuseIfUnchanged(state.timeline),
                cachedAt = meta?.syncedAt ?: state.cachedAt,
                context = if (meta == null) state.context else state.context ?: measuredContext(state.selected, state.sessionId, meta.context),
                hasNewerHistory = built.hasAfter,
                transcriptRevision = state.transcriptRevision + if (requested) 1 else 0,
                // A session just created has nothing before its first prompt, which is held here: it is
                // whole from that prompt's row instead of waiting for the server's history.
                loaded = state.loaded || built.history != null || (state.createdReceipts.containsKey(state.sessionId ?: "") && built.timeline.isNotEmpty()),
                subagents = if (built.subagents == state.subagents) state.subagents else built.subagents,
            )
        }
    }

    /* ---- paging, jumps, truncated rows ---- */

    /** The rows before the oldest one held; a no-op while one is loading, after a failure, or at the start. */
    fun loadOlder() = page(TimelineAnchor.BEFORE)

    /** The rows after the newest one held, while the window is away from the head. */
    fun loadNewer() = page(TimelineAnchor.FROM)

    /** The open conversation and its window's generation, with the rows held (find's view of them), read under the lock. */
    suspend fun <T> withHeld(block: (sessionId: String, generation: String?, rows: RowWindow) -> T): T? {
        val lane = main ?: return null
        return lock.withLock { if (main === lane) block(lane.sessionId, lane.rows.window.generation, lane.rows.window) else null }
    }

    /** Replaces the window with the rows around [pos], e.g. a turn of the outline or a search hit. */
    fun jumpTo(pos: Long) = page(TimelineAnchor.AROUND, pos)

    /** Back to the newest rows after paging or jumping away: the stream is dialled for a snapshot. */
    fun jumpToLatest() {
        if (hooks.unauthenticated.value) return
        val lane = main ?: return
        scope.launch {
            if (main !== lane || core.value.sessionId != lane.sessionId) return@launch
            pageJob?.cancel()
            pageJob = null
            core.update { it.copy(historyRequest = it.historyRequest + 1, loadingHistory = false, historyError = null) }
            val away = lock.withLock { lane.rows.window.hasAfter.also { if (it) lane.rows.forgetCursor() } }
            if (away && main === lane && core.value.sessionId == lane.sessionId) open(lane.sessionId, null)
        }
    }

    private fun page(anchor: TimelineAnchor, at: Long? = null) {
        if (hooks.unauthenticated.value) return
        val lane = main ?: return
        val held = core.value
        if (held.sessionId != lane.sessionId || held.loadingHistory || (anchor == TimelineAnchor.BEFORE && held.historyError != null)) return
        val epoch = held.epoch
        var request = 0L
        core.update { request = it.historyRequest + 1; it.copy(historyRequest = request, loadingHistory = true) }
        pageJob = scope.launch {
            try {
                val target = lock.withLock {
                    val rows = lane.rows.window
                    val generation = rows.generation ?: return@withLock null
                    val pos = when (anchor) {
                        TimelineAnchor.BEFORE -> rows.firstPos.takeIf { rows.hasBefore }
                        TimelineAnchor.FROM -> rows.lastPos.takeIf { rows.hasAfter }
                        TimelineAnchor.AROUND -> at
                    } ?: return@withLock null
                    generation to pos
                } ?: return@launch
                val page = fetchPage(lane.sessionId, MAIN_LANE, target.first, anchor, target.second)
                lock.withLock {
                    if (core.value.epoch != epoch || core.value.historyRequest != request || main !== lane) return@launch
                    if (!withContext(background) { lane.rows.page(anchor, page) }) return@launch
                    publishLocked(core.value.dial, lane, requested = true)
                }
                scheduleSave(lane)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (core.value.epoch != epoch || core.value.historyRequest != request || main !== lane) return@launch
                log("sync page failed ${error::class.simpleName}: ${error.message}")
                if (error.rejectsDevice()) hooks.signedOut()
                if (error is SyncServerTooOldException) tooOld(core.value.dial)
                if (anchor == TimelineAnchor.BEFORE) core.reduce(epoch) { it.copy(historyError = error.message ?: L10n.uiText("sync.historyLoadFailed")) }
            } finally {
                core.reduce(epoch) { if (it.historyRequest == request) it.copy(loadingHistory = false) else it }
            }
        }
    }

    /** One page, retried after 1 s and 2 s before the failure is the reader's. */
    private suspend fun fetchPage(sessionId: String, lane: SyncLane, generation: String, anchor: TimelineAnchor, pos: Long): TimelinePage {
        var failures = 0
        while (true) {
            try {
                return api.syncTimeline(sessionId, lane, generation, anchor, pos, window)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                failures += 1
                if (error is RiffetUnauthenticatedException || failures >= PAGE_ATTEMPTS) throw error
                delay(PAGE_RETRY_MILLIS shl (failures - 1))
            }
        }
    }

    /**
     * The full text of a row cut to a preview: `GET /api/sessions/:id/blobs/:blobRef`. The blob is the
     * whole row, or its full text; either replaces the preview until the row changes again.
     */
    suspend fun expandRow(key: String): Boolean {
        val lane = main ?: return false
        val row = lock.withLock { lane.rows.window.row(key) } ?: return false
        // Opened again: the row this version expanded to is still held.
        if (lock.withLock { lane.expanded[key]?.seq == row.seq }) return true
        if (hooks.unauthenticated.value) return false
        val blob = row.truncated?.blobRef ?: return false
        val text = try {
            api.sessionBlob(lane.sessionId, blob)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            log("sync blob failed ${error::class.simpleName}: ${error.message}")
            return false
        }
        val full = withContext(background) { expandedRow(row, text) } ?: return false
        lock.withLock {
            if (main !== lane) return false
            lane.expanded[key] = full
            publishLocked(core.value.dial, lane, requested = true)
        }
        return true
    }

    /* ---- the device copy ---- */

    private fun scheduleSave(lane: MainLane) {
        if (cache == null) return
        saveJob?.cancel()
        saveJob = scope.launch {
            delay(SAVE_DELAY_MILLIS)
            if (main !== lane) return@launch
            write(lane, synced = core.value.cachedAt == null)
        }
    }

    /** Writes the open lane now, e.g. as the app leaves the foreground. */
    fun flush() {
        val lane = main ?: return
        if (cache == null) return
        saveJob?.cancel()
        val synced = core.value.cachedAt == null
        saveJob = scope.launch { write(lane, synced) }
    }

    /** The open lane's last write, frozen now and run by the host after [clear]. */
    fun captureFinalFlush(): suspend () -> Unit {
        saveJob?.cancel()
        saveJob = null
        val lane = main ?: return {}
        val synced = core.value.cachedAt == null
        return { write(lane, synced) }
    }

    private suspend fun write(lane: MainLane, synced: Boolean) {
        val cache = cache ?: return
        // capture drains the changed keys. Keep writes for this lane in order, and finish a
        // captured write even when a newer flush cancels this job. Otherwise the next capture
        // can persist a newer cursor with none of the rows that advanced it.
        lane.writeLock.withLock {
            withContext(NonCancellable) {
                val state = core.value
                val context = state.context.takeIf { state.sessionId == lane.sessionId }
                val outline = _outline.value.takeIf { main === lane }?.let { SyncOutline(it.turnCount, it.turns.takeLast(OUTLINE_STORED)) }
                val snapshot = lock.withLock {
                    withContext(background) { lane.rows.capture(lane.sessionId, context, hooks.activityStamp(lane.sessionId), outline, synced) }
                } ?: return@withContext
                try {
                    cache.save(snapshot)
                } catch (_: Throwable) {
                    // A full disk costs the device copy, never the conversation; the next save rewrites it.
                    lock.withLock { lane.rows.window.markRewrite() }
                }
            }
        }
    }

    /* ---- subagent lanes ---- */

    /**
     * [toolCallId]'s lane, live while collected: its stream opens with the first collector and closes
     * with the last. Lanes belong to the open conversation and close with it.
     */
    fun lane(toolCallId: String): Flow<LaneView> = flow {
        val child = lanesLock.withLock {
            if (hooks.unauthenticated.value) return@withLock null
            val owner = main ?: return@withLock null
            val lane = lanes[toolCallId]?.takeIf { it.owner === owner }
                ?: ChildLane(owner, toolCallId).also { fresh -> lanes.put(toolCallId, fresh)?.stop() }
            lane.refs += 1
            if (lane.job == null) lane.start()
            lane
        }
        if (child == null) {
            emit(LaneView(toolCallId))
            return@flow
        }
        try {
            emitAll(child.view)
        } finally {
            withContext(NonCancellable) {
                lanesLock.withLock {
                    child.refs -= 1
                    if (child.refs <= 0 && lanes[toolCallId] === child) {
                        lanes.remove(toolCallId)
                        child.stop()
                    }
                }
            }
        }
    }

    /** The rows before [toolCallId]'s oldest; a no-op unless its lane is open. */
    fun loadOlderLane(toolCallId: String) {
        val owner = main ?: return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val request = coroutineContext[Job]
            val child = lanesLock.withLock {
                if (hooks.unauthenticated.value) return@launch
                if (main !== owner || _loadingLane.value != null || _laneError.value != null) return@launch
                val child = lanes[toolCallId]?.takeIf { it.owner === owner } ?: return@launch
                child.historyJob = request
                historyLane = child
                _loadingLane.value = toolCallId
                child
            }
            try {
                val target = child.lock.withLock {
                    val rows = child.rows.window
                    val generation = rows.generation ?: return@withLock null
                    val first = rows.firstPos.takeIf { rows.hasBefore } ?: return@withLock null
                    generation to first
                } ?: return@launch
                val page = fetchPage(child.sessionId, child.lane, target.first, TimelineAnchor.BEFORE, target.second)
                child.lock.withLock {
                    if (main !== owner) return@launch
                    withContext(background) {
                        if (child.rows.page(TimelineAnchor.BEFORE, page)) child.publish(requested = true)
                    }
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                lanesLock.withLock {
                    if (main !== owner || child.historyJob !== request) return@launch
                    _laneError.value = syncFailureText(error)
                }
                // Signing out retires every child and takes lanesLock again.
                if (error.rejectsDevice()) hooks.signedOut()
            } finally {
                withContext(NonCancellable) {
                    lanesLock.withLock {
                        if (child.historyJob === request) {
                            child.historyJob = null
                            _loadingLane.value = null
                        }
                    }
                }
            }
        }
    }

    fun clearLaneError() {
        _laneError.value = null
    }

    /** Retire old visits on navigation, and all visits on sign-out. */
    private fun releaseLanes(includeCurrent: Boolean = false) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lanesLock.withLock {
                val gone = lanes.filterValues { includeCurrent || it.owner !== main }
                gone.forEach { (key, lane) ->
                    lanes.remove(key)
                    lane.stop()
                }
            }
        }
    }

    /** A subagent's lane: its own stream and window; the hello's control state belongs to the main lane. */
    private inner class ChildLane(val owner: MainLane, val toolCallId: String) {
        val sessionId get() = owner.sessionId
        val lane: SyncLane = "sub:$toolCallId"
        val rows = LaneRows(window)
        val lock = Mutex()
        val view = MutableStateFlow(LaneView(toolCallId))
        var refs = 0
        var job: Job? = null
        var historyJob: Job? = null
        var currentDial: SyncDial? = null
        private var items = HashMap<String, CachedItem>()

        fun start() {
            job = scope.launch {
                try {
                    redialOnOverflow {
                        val cursor = lock.withLock { rows.applied }
                        val dial = SyncDial(this, api.syncStream(sessionId, lane, window, cursor), background)
                        lanesLock.withLock { currentDial = dial }
                        try {
                            dial.consume { frame ->
                                lock.withLock {
                                    withContext(background) {
                                        val changed = when (frame) {
                                            is SyncFrame.Hello -> rows.hello(frame).let { false }
                                            is SyncFrame.Snapshot -> rows.snapshot(frame)
                                            is SyncFrame.Rows -> rows.rows(frame)
                                            is SyncFrame.Reset -> rows.reset().let { false }
                                            else -> false
                                        }
                                        if (changed) publish()
                                    }
                                }
                            }
                        } finally {
                            withContext(NonCancellable) {
                                lanesLock.withLock { if (currentDial === dial) currentDial = null }
                            }
                        }
                    }
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Throwable) {
                    lanesLock.withLock {
                        if (main !== owner || lanes[toolCallId] !== this@ChildLane) return@launch
                        view.update { it.copy(error = syncFailureText(error)) }
                    }
                    if (error.rejectsDevice()) hooks.signedOut()
                }
            }
        }

        fun stop() {
            job?.cancel()
            job = null
            historyJob?.cancel()
            historyJob = null
            if (historyLane === this) {
                historyLane = null
                _loadingLane.value = null
                _laneError.value = null
            }
        }

        /** Builds and publishes rows on the background context while [lock] is held. */
        fun publish(requested: Boolean = false) {
            val built = ArrayList<TimelineItem>()
            val cached = HashMap<String, CachedItem>()
            for (row in rows.window.list) {
                val held = items[row.key]
                val item = if (held != null && held.row === row) held.item else timelineItem(row, sessionId) ?: continue
                built += item
                cached[row.key] = CachedItem(row, null, item)
            }
            items = cached
            view.update {
                it.copy(items = built, loaded = true, hasBefore = rows.window.hasBefore,
                    transcriptRevision = it.transcriptRevision + if (requested) 1 else 0)
            }
        }
    }

    private fun describe(frame: SyncFrame): String = when (frame) {
        is SyncFrame.Hello -> "Hello ${frame.generation} ${frame.mode} head=${frame.headSeq} runs=${frame.runs.size} control=${frame.control?.revision}"
        is SyncFrame.Snapshot -> "Snapshot ${frame.generation} part=${frame.part} final=${frame.final} n=${frame.rows.size} asOf=${frame.asOfSeq}"
        is SyncFrame.Rows -> "Rows ${frame.from}..${frame.to} n=${frame.upserts.size} deletes=${frame.deletes?.size ?: 0}"
        is SyncFrame.Reset -> "Reset ${frame.generation} ${frame.reason}"
        is SyncFrame.Status -> "Status ${frame.status.phase}"
        is SyncFrame.Control -> "Control rev=${frame.control.revision} runtime=${frame.control.runtime} inbox=${frame.control.inbox.size} turn=${frame.control.activeTurn != null}"
        is SyncFrame.Unknown -> "Unknown ${frame.type}"
        else -> frame::class.simpleName.orEmpty()
    }
}

/** What the connection says once the server turns out not to speak sync v3 (docs/SYNC-V3.md, 下线 v2). */
internal val SERVER_TOO_OLD_REASON: String get() = L10n.uiText("sync.serverTooOld")

/** Turns of the outline kept with the device copy: as many as a hello brings. */
private const val SESSION_DELETED_CODE = "SESSION_DELETED"
private const val OUTLINE_STORED = 50

private const val PAGE_ATTEMPTS = 3
private const val PAGE_RETRY_MILLIS = 1_000L

/**
 * What a failed sync tells the reader. An HTTP error and a server's refusal carry text the catalogs
 * localise; a transport exception's message (a socket or TLS diagnostic) is for the log, not the page.
 */
internal fun syncFailureText(error: Throwable): String = when (error) {
    is RiffetHttpException -> error.message
    is SyncRejectedException -> L10n.serverError(error.code, emptyMap(), error.message.orEmpty())
    else -> L10n.uiText("sync.serverUnreachable")
}.ifBlank { L10n.uiText("sync.connectionFailed") }

/** Keep [previous]'s list identity when every item instance is unchanged, avoiding redundant presentation passes. */
private fun List<TimelineItem>.reuseIfUnchanged(previous: List<TimelineItem>): List<TimelineItem> {
    if (size != previous.size) return this
    for (index in indices) if (this[index] !== previous[index]) return this
    return previous
}
