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
import kotlinx.coroutines.flow.first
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
import riffet.contracts.NativeStatusPhase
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
import riffet.shared.syncOutline
import riffet.shared.syncStream
import riffet.shared.syncTimeline
import riffet.ui.composer.OutboxEntry

/** What [SessionSync] needs of the store around it. */
internal class SyncHooks(
    val pendingEntries: suspend (List<Run>) -> List<OutboxEntry>,
    val upsertEntries: suspend (Run) -> Unit,
    val applySession: (Session) -> Unit,
    val signedOut: () -> Unit,
    val unauthenticated: StateFlow<Boolean>,
    val liveMetrics: MutableStateFlow<Map<String, RunMetrics>>,
    val paused: () -> Boolean,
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
    private var beforeJob: Job? = null
    private var afterJob: Job? = null
    private var jumpJob: Job? = null
    private var jumpRequest: Long = 0L
    private var outlineJob: Job? = null
    private var outlineUpdates: HashMap<String, TurnOutlineV3>? = null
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
        stopMain(redial)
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
        if (hooks.paused()) return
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
        stopMain()
        withCurrentChildren { pauseLocked() }
    }

    private fun stopMain(redial: Boolean = false) {
        stopStream()
        if (!redial) cancelExpansions()
        cancelPagingJobs()
        outlineJob?.cancel()
        outlineJob = null
        outlineUpdates = null
    }

    /** The pairing screen can cover a still-collected child. Keep its last view, stop its work. */
    fun signedOut() {
        stopMain()
        releaseLanes(includeCurrent = true)
    }

    /** [SessionStore.clear]: no stream, lane or write of this conversation outlives it. */
    fun clear() {
        stopMain()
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

    private fun cancelPagingJobs(clearErrors: Boolean = false) {
        beforeJob?.cancel()
        beforeJob = null
        afterJob?.cancel()
        afterJob = null
        jumpJob?.cancel()
        jumpJob = null
        jumpRequest += 1
        core.update { state ->
            state.copy(
                historyRequest = state.historyRequest + 1,
                newerHistoryRequest = state.newerHistoryRequest + 1,
                loadingHistory = false,
                loadingNewerHistory = false,
                historyError = if (clearErrors) null else state.historyError,
                newerHistoryError = if (clearErrors) null else state.newerHistoryError,
            )
        }
    }

    /** A normal wake only skips backoff. After a pause or handoff the parent
     * has already reopened; each observed child must resume its own cursor. */
    fun wake(redial: Boolean) {
        if (!redial) currentDial?.wake()
        withCurrentChildren { if (redial) restart() else currentDial?.wake() }
    }

    private fun withCurrentChildren(action: ChildLane.() -> Unit) {
        val owner = main ?: return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lanesLock.withLock {
                if (main === owner) lanes.values.forEach { if (it.owner === owner) it.action() }
            }
        }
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
                // List prefetch can persist an empty window before the first native import.
                cache?.loadOpening(lane.sessionId, background)?.takeIf { it.rows.isNotEmpty() }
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
                        lane.initialRead = null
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
                            is StreamConnection.Reconnecting -> {
                                releaseInitialRead(token, lane)
                                hooks.failed()
                            }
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
                else -> {
                    releaseInitialRead(token, lane)
                    core.reduceDial(token) {
                        it.withoutLiveStatus().copy(connection = RiffetConnectionState.Failed(syncFailureText(error)))
                    }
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

    private fun StoreState.needsImmediateHistory(): Boolean =
        interaction != null || status?.phase == NativeStatusPhase.ATTENTION || status?.requiredAction != null ||
            control?.interaction != null || control?.requiredAction != null || control?.blockage != null ||
            status?.history?.state == "error" || control?.history?.state == "error" ||
            status?.noticeLevel == "error" || control?.noticeLevel == "error" ||
            connection is RiffetConnectionState.Reconnecting || inFlight.isNotEmpty()

    private suspend fun releaseInitialRead(token: Int, lane: MainLane) {
        lock.withLock {
            if (core.value.dial != token || main !== lane || lane.initialRead == null) return
            lane.initialRead = null
            if (lane.pendingPublication) {
                publishLocked(token, lane)
                scheduleSave(lane)
            }
        }
    }

    private suspend fun handle(token: Int, lane: MainLane, frame: SyncFrame) {
        if (core.value.dial != token || main !== lane) return
        AppLog.detail("store") { "sync frame ${describe(frame)}" }
        when (frame) {
            is SyncFrame.Hello -> {
                // The window/history can still show the previous generation until the snapshot
                // arrives. Remember the control generation at hello, not at that later publication,
                // so repeated identical hellos do not abandon a POST in flight.
                val firstHello = lane.interactionGeneration == null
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
                    val opened = core.value
                    lane.initialRead = if (firstHello && frame.catchingUp && !opened.loaded &&
                        opened.timeline.isEmpty() && lane.sessionId !in opened.createdReceipts &&
                        !opened.needsImmediateHistory()
                    ) MainLane.InitialRead(frame.generation) else null
                    caughtUp
                }
                hooks.observeStops(lane.sessionId, frame.control, true)
                if (core.value.dial != token || main !== lane) return
                pruneMetrics(frame.runs)
                _liveActivities.value = frame.activities
                _outline.value = SyncOutlineState(frame.outline.turnCount, frame.outline.turns, lane.sessionId)
                outlineUpdates = null
                if (frame.outline.turnCount > frame.outline.turns.size) {
                    loadFullOutline(token, lane, frame.generation)
                }
                _outputs.value = frame.outputs
                if (deltaCaughtUp) caughtUp(token, lane)
            }
            is SyncFrame.Snapshot -> {
                lock.withLock {
                    val built = withContext(background) {
                        if (lane.rows.snapshot(frame)) buildReceived(lane) else null
                    } ?: return
                    // Even a same-generation snapshot (overflow / reconnect) replaces the window and invalidates
                    // any in-flight history page asked against the previous window edges.
                    cancelPagingJobs(clearErrors = true)
                    commitLocked(token, lane, built, resetPaging = true)
                }
                caughtUp(token, lane)
            }
            is SyncFrame.Rows -> {
                frame.upserts.filter { (it.body as? TimelineRow.Body.Assistant)?.phase == TimelineRow.Phase.FINAL_ANSWER }.forEach { row ->
                    log("sync final answer ${lane.sessionId} seq=${row.seq} chars=${(row.body as TimelineRow.Body.Assistant).text.length}")
                }
                lock.withLock {
                    val built = withContext(background) {
                        if (lane.rows.rows(frame) || lane.initialRead != null) buildReceived(lane) else null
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
                cancelPagingJobs(clearErrors = true)
                outlineJob?.cancel()
                outlineJob = null
                outlineUpdates = null
                core.reduceDial(token) { state ->
                    state.copy(interactionObservation = state.interactionObservation + 1)
                }
                // The rows on screen stay until the snapshot replaces them; nothing stored of the old generation can be resumed.
                lock.withLock {
                    lane.initialRead = null
                    lane.rows.reset()
                }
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
                    if (lane.initialRead != null) {
                        core.reduceDial(token) { state -> state.withServerRuns(frame.runs, entries) }
                        return@withLock
                    }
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
                    if (lane.initialRead != null) {
                        core.reduceDial(token) { state -> state.upsertRun(frame.run) }
                        return@withLock
                    }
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
            is SyncFrame.Outline -> {
                outlineUpdates?.let { pending -> for (turn in frame.turns) pending[turn.turn] = turn }
                _outline.update { held ->
                    // A turn announced with no rows is gone (a queued message withdrawn or replaced).
                    val changed = frame.turns.associateBy { it.turn }
                    val kept = held?.turns.orEmpty().mapNotNull { turn -> changed[turn.turn].let { update -> if (update == null) turn else update.takeIf { it.rows > 0 } } }
                    val known = held?.turns.orEmpty().mapTo(HashSet()) { it.turn }
                    SyncOutlineState(frame.turnCount, (kept + frame.turns.filter { it.turn !in known && it.rows > 0 }).sortedBy { it.startPos }, lane.sessionId)
                }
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
            is SyncFrame.Error -> Unit
            is SyncFrame.CaughtUp -> lock.withLock {
                val read = lane.initialRead
                if (read != null && read.generation == frame.generation) {
                    read.headSeq = frame.headSeq
                    if (!lane.awaitingHistory()) {
                        publishLocked(token, lane)
                        caughtUp(token, lane)
                    }
                } else if (lane.rows.markCaughtUp(frame) && core.value.cachedAt != null) caughtUp(token, lane)
            }
            is SyncFrame.Unknown -> if (frame.type == HEARTBEAT && lock.withLock { lane.rows.heartbeat() } && core.value.cachedAt != null) caughtUp(token, lane)
        }
        if ((frame is SyncFrame.Status || frame is SyncFrame.Interaction || frame is SyncFrame.Control) &&
            core.value.needsImmediateHistory()
        ) releaseInitialRead(token, lane)
    }

    /**
     * Loads the full lane outline beyond hello's trailing turns so TurnNavigator shows the real turn
     * count and can jump anywhere. Any live `SyncFrame.Outline` updates received while HTTP is in
     * flight are overlaid onto the response so live turns are never reverted or lost.
     */
    private fun loadFullOutline(token: Int, lane: MainLane, generation: String) {
        outlineJob?.cancel()
        val liveUpdates = HashMap<String, TurnOutlineV3>()
        outlineUpdates = liveUpdates
        outlineJob = scope.launch {
            try {
                val full = try {
                    api.syncOutline(lane.sessionId, MAIN_LANE, generation)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    return@launch
                }
                if (core.value.dial != token || main !== lane || lane.interactionGeneration != generation) return@launch
                val merged = LinkedHashMap<String, TurnOutlineV3>(full.turns.size + liveUpdates.size)
                for (turn in full.turns) if (turn.rows > 0) merged[turn.turn] = turn
                for ((turnId, update) in liveUpdates) {
                    if (update.rows > 0) merged[turnId] = update else merged.remove(turnId)
                }
                val ordered = merged.values.sortedBy { it.startPos }
                _outline.update { current ->
                    val count = maxOf(full.turnCount, current?.turnCount ?: 0L, ordered.size.toLong())
                    SyncOutlineState(count, ordered, lane.sessionId)
                }
            } finally {
                if (outlineUpdates === liveUpdates) outlineUpdates = null
            }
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
            // Server run updates also wake the outbox observer. Only local sends bypass the read.
            val state = core.value
            if (lane.initialRead != null && state.inFlight.isEmpty() && lane.sessionId !in state.createdReceipts &&
                state.runs.none { it.native?.fingerprint == "client-pending" }
            ) return
            publishLocked(token, lane)
        }
    }

    /** Publishes the window while [lock] still protects any requested change to it. */
    private suspend fun publishLocked(token: Int, lane: MainLane, requested: Boolean = false) {
        val built = withContext(background) { buildLocked(lane) }
        commitLocked(token, lane, built, requested)
    }

    private fun buildReceived(lane: MainLane): LaneBuild? {
        lane.pendingPublication = true
        if (lane.awaitingHistory()) return null
        return buildLocked(lane)
    }

    private fun buildLocked(lane: MainLane): LaneBuild {
        val state = core.value
        val receiptKey = state.createdReceipts[lane.sessionId]?.let(::userRowKey)
        return traced("riffet.sync.build") { lane.build(state.runs, receiptKey) }
    }

    private fun commitLocked(
        token: Int,
        lane: MainLane,
        built: LaneBuild,
        requested: Boolean = false,
        stored: CachedTimeline? = null,
        resetPaging: Boolean = false,
    ) {
        if (core.value.dial != token || main !== lane) return
        lane.initialRead = null
        lane.pendingPublication = false
        val meta = stored?.meta
        if (meta != null) {
            meta.outline?.let { _outline.value = SyncOutlineState(it.turnCount, it.turns, lane.sessionId) }
            log("sync restored ${lane.sessionId} rows=${stored.rows.size} seq=${meta.lastSeq} tailSeq=${stored.rows.lastOrNull()?.seq}")
        }
        if (_truncated.value != built.truncated) _truncated.value = built.truncated
        _head.value = lane.rows.applied?.seq ?: 0L
        core.reduceDial(token) { state ->
            val next = if (resetPaging || state.history?.generation != built.history?.generation) {
                state.droppingHistory(built.history)
            } else {
                state.copy(history = built.history)
            }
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

    /** Reports which end of the window the reader is nearer to, guiding over-budget eviction. */
    fun setReaderAtEnd(atEnd: Boolean) {
        val lane = main ?: return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lock.withLock {
                if (main === lane) lane.rows.window.updateReaderAtEnd(atEnd)
            }
        }
    }

    /** The rows before the oldest one held; independent of [loadNewer]. */
    fun loadOlder() = pageEdge(PageMode.BEFORE)

    /** The rows after the newest one held, while the window is away from the head; independent of [loadOlder]. */
    fun loadNewer() = pageEdge(PageMode.FROM)

    /** The open conversation and its window's generation, with the rows held (find's view of them), read under the lock. */
    suspend fun <T> withHeld(block: (sessionId: String, generation: String?, rows: RowWindow) -> T): T? {
        val lane = main ?: return null
        return lock.withLock { if (main === lane) block(lane.sessionId, lane.rows.window.generation, lane.rows.window) else null }
    }

    /** Replaces the window with the rows around [pos]; cancels any in-flight older/newer page so a jump is never dropped. */
    fun jumpTo(pos: Long) = replaceWindow(pos)

    /**
     * Back to the newest rows after paging or jumping away: cancels in-flight older/newer pages and
     * fetches the latest window over HTTP while keeping the live SSE stream open (falling back to a
     * fresh stream snapshot only if the stream isn't live or HTTP cannot answer).
     */
    fun jumpToLatest() {
        if (hooks.unauthenticated.value || hooks.paused()) return
        val lane = main ?: return
        val held = core.value
        if (held.sessionId != lane.sessionId) return
        cancelPagingJobs(clearErrors = true)
        val epoch = held.epoch
        val myJump = jumpRequest
        jumpJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var began = false
            var markedLoading = false
            try {
                val target = lock.withLock {
                    if (main !== lane || core.value.epoch != epoch || jumpRequest != myJump) return@withLock null
                    val rows = lane.rows.window
                    if (!rows.hasAfter) return@withLock null
                    val generation = rows.generation
                    val live = streamJob?.isActive == true
                    if (generation == null || !live || lane.rows.generationStale) {
                        lane.rows.forgetCursor()
                        return@withLock LatestTarget.Redial
                    }
                    rows.beginPage()
                    began = true
                    markedLoading = true
                    core.reduce(epoch) { if (jumpRequest == myJump) it.copy(loadingNewerHistory = true) else it }
                    LatestTarget.Http(generation, lane.rows.windowEpoch)
                } ?: return@launch
                if (target is LatestTarget.Redial) {
                    if (main === lane && core.value.sessionId == lane.sessionId) open(lane.sessionId, null)
                    return@launch
                }
                target as LatestTarget.Http
                val page = try {
                    fetchPage(lane.sessionId, MAIN_LANE, target.generation, TimelineAnchor.BEFORE, MAX_LATEST_POS)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    null
                }
                if (page == null) {
                    // 409 generation changed or transient error: fall back to a fresh stream snapshot.
                    val shouldRedial = lock.withLock {
                        if (began) { lane.rows.window.endPage(); began = false }
                        val valid = core.value.epoch == epoch && jumpRequest == myJump && main === lane && lane.rows.window.hasAfter
                        if (valid) lane.rows.forgetCursor()
                        valid
                    }
                    if (shouldRedial && main === lane && core.value.sessionId == lane.sessionId) open(lane.sessionId, null)
                    return@launch
                }
                lock.withLock {
                    if (core.value.epoch != epoch || jumpRequest != myJump || main !== lane) return@launch
                    if (lane.rows.windowEpoch != target.windowEpoch || page.generation != lane.rows.window.generation) return@launch
                    val merged = withContext(background) { lane.rows.page(PageMode.LATEST, page) }
                    if (began) { lane.rows.window.endPage(); began = false }
                    if (!merged.applied) return@launch
                    publishLocked(core.value.dial, lane, requested = true)
                }
                scheduleSave(lane)
            } finally {
                if (began) {
                    withContext(NonCancellable) { lock.withLock { lane.rows.window.endPage() } }
                }
                if (markedLoading) {
                    core.reduce(epoch) { if (jumpRequest == myJump) it.copy(loadingNewerHistory = false) else it }
                }
            }
        }
    }

    private fun pageEdge(mode: PageMode) {
        if (hooks.unauthenticated.value || hooks.paused()) return
        val lane = main ?: return
        val held = core.value
        val before = mode == PageMode.BEFORE
        if (held.sessionId != lane.sessionId || jumpJob?.isActive == true) return
        if (before && (beforeJob?.isActive == true || held.loadingHistory || held.historyError != null)) return
        if (!before && (afterJob?.isActive == true || held.loadingNewerHistory || held.newerHistoryError != null)) return
        val epoch = held.epoch
        val job = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var began = false
            var request = 0L
            try {
                // Verify eligibility under `lock` BEFORE mutating `loading*` so a no-op probe
                // (at start/end, `olderFull`/`newerFull`, or stale 409 generation) never toggles
                // loading state and triggers a UI recomposition loop.
                val target = lock.withLock {
                    if (main !== lane || core.value.epoch != epoch || jumpJob?.isActive == true) return@withLock null
                    if (lane.rows.generationStale) return@withLock null
                    val rows = lane.rows.window
                    val generation = rows.generation ?: return@withLock null
                    val pos = if (before) {
                        if (rows.olderFull && rows.readerAtEnd == true) return@withLock null
                        rows.firstPos.takeIf { rows.hasBefore }
                    } else {
                        if (rows.newerFull && rows.readerAtEnd == false) return@withLock null
                        rows.lastPos.takeIf { rows.hasAfter }
                    } ?: return@withLock null
                    rows.beginPage()
                    began = true
                    core.reduce(epoch) { state ->
                        if (before) {
                            request = state.historyRequest + 1
                            state.copy(historyRequest = request, loadingHistory = true)
                        } else {
                            request = state.newerHistoryRequest + 1
                            state.copy(newerHistoryRequest = request, loadingNewerHistory = true)
                        }
                    }
                    PageTarget(generation, pos, lane.rows.windowEpoch)
                } ?: return@launch
                if (request == 0L) return@launch
                val anchor = if (before) TimelineAnchor.BEFORE else TimelineAnchor.FROM
                var page = fetchPage(lane.sessionId, MAIN_LANE, target.generation, anchor, target.pos)
                if (page == null) {
                    lock.withLock {
                        if (main === lane && lane.rows.window.generation == target.generation) lane.rows.markGenerationStale()
                    }
                    return@launch
                }
                // Server `from` is inclusive (`pos >= from`): if `lastPos` holds an exempt oversized row (> page budget),
                // `from=lastPos` returns only that row with `hasAfter=true`. Because RowWindow keeps whole `pos` groups,
                // advancing strictly past `lastPos` makes clean forward progress without skipping any row.
                if (!before && page.hasAfter && page.rows.all { it.pos <= target.pos }) {
                    page = fetchPage(lane.sessionId, MAIN_LANE, target.generation, TimelineAnchor.FROM, target.pos + 1)
                    if (page == null) {
                        lock.withLock {
                            if (main === lane && lane.rows.window.generation == target.generation) lane.rows.markGenerationStale()
                        }
                        return@launch
                    }
                }
                var shouldSave = false
                lock.withLock {
                    val validRequest = if (before) core.value.historyRequest == request else core.value.newerHistoryRequest == request
                    if (core.value.epoch != epoch || !validRequest || main !== lane) return@launch
                    val rows = lane.rows.window
                    if (lane.rows.windowEpoch != target.windowEpoch || page.generation != rows.generation) return@launch
                    // Fence against concurrent edge eviction/replacement while the HTTP page was in flight.
                    val currentAnchor = if (before) rows.firstPos else rows.lastPos
                    if (currentAnchor != target.pos) return@launch
                    val merged = withContext(background) { lane.rows.page(mode, page) }
                    if (began) { rows.endPage(); began = false }
                    if (!merged.applied || merged.full) return@launch
                    if (merged.added > 0 || merged.edgeChanged) {
                        publishLocked(core.value.dial, lane, requested = true)
                        shouldSave = !rows.hasAfter
                    }
                }
                if (shouldSave) scheduleSave(lane)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                val validRequest = request != 0L && (if (before) core.value.historyRequest == request else core.value.newerHistoryRequest == request)
                if (core.value.epoch != epoch || !validRequest || main !== lane) return@launch
                log("sync page failed ${error::class.simpleName}: ${error.message}")
                if (error.rejectsDevice()) hooks.signedOut()
                if (error is SyncServerTooOldException) tooOld(core.value.dial)
                val message = error.message ?: L10n.uiText("sync.historyLoadFailed")
                core.reduce(epoch) { state ->
                    if (before) state.copy(historyError = message) else state.copy(newerHistoryError = message)
                }
            } finally {
                if (began) {
                    withContext(NonCancellable) { lock.withLock { lane.rows.window.endPage() } }
                }
                if (request != 0L) {
                    core.reduce(epoch) { state ->
                        if (before) {
                            if (state.historyRequest == request) state.copy(loadingHistory = false) else state
                        } else {
                            if (state.newerHistoryRequest == request) state.copy(loadingNewerHistory = false) else state
                        }
                    }
                }
            }
        }
        if (before) beforeJob = job else afterJob = job
    }

    private fun replaceWindow(at: Long) {
        if (hooks.unauthenticated.value || hooks.paused()) return
        val lane = main ?: return
        val held = core.value
        if (held.sessionId != lane.sessionId) return
        cancelPagingJobs(clearErrors = true)
        val epoch = held.epoch
        val myJump = jumpRequest
        jumpJob = scope.launch(start = CoroutineStart.UNDISPATCHED) {
            var began = false
            var markedLoading = false
            try {
                val target = lock.withLock {
                    if (main !== lane || core.value.epoch != epoch || jumpRequest != myJump) return@withLock null
                    if (lane.rows.generationStale) return@withLock null
                    val rows = lane.rows.window
                    val generation = rows.generation ?: return@withLock null
                    rows.beginPage()
                    began = true
                    markedLoading = true
                    core.reduce(epoch) { if (jumpRequest == myJump) it.copy(loadingHistory = true) else it }
                    PageTarget(generation, at, lane.rows.windowEpoch)
                } ?: return@launch
                val page = fetchPage(lane.sessionId, MAIN_LANE, target.generation, TimelineAnchor.AROUND, target.pos)
                if (page == null) {
                    lock.withLock {
                        if (main === lane && lane.rows.window.generation == target.generation) lane.rows.markGenerationStale()
                    }
                    return@launch
                }
                var shouldSave = false
                lock.withLock {
                    if (core.value.epoch != epoch || jumpRequest != myJump || main !== lane) return@launch
                    val rows = lane.rows.window
                    if (lane.rows.windowEpoch != target.windowEpoch || page.generation != rows.generation) return@launch
                    val merged = withContext(background) { lane.rows.page(PageMode.AROUND, page) }
                    if (began) { rows.endPage(); began = false }
                    if (!merged.applied) return@launch
                    publishLocked(core.value.dial, lane, requested = true)
                    shouldSave = !rows.hasAfter
                }
                if (shouldSave) scheduleSave(lane)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (core.value.epoch != epoch || jumpRequest != myJump || main !== lane) return@launch
                log("sync jump failed ${error::class.simpleName}: ${error.message}")
                if (error.rejectsDevice()) hooks.signedOut()
                if (error is SyncServerTooOldException) tooOld(core.value.dial)
            } finally {
                if (began) {
                    withContext(NonCancellable) { lock.withLock { lane.rows.window.endPage() } }
                }
                if (markedLoading) {
                    core.reduce(epoch) { if (jumpRequest == myJump) it.copy(loadingHistory = false) else it }
                }
            }
        }
    }

    /**
     * One page, retried after 1 s and 2 s before the failure is the reader's.
     * HTTP 409 `SYNC_GENERATION_CHANGED` returns null immediately without retrying or showing an error:
     * the live stream's reset + snapshot replaces the lane automatically.
     */
    private suspend fun fetchPage(
        sessionId: String,
        lane: SyncLane,
        generation: String,
        anchor: TimelineAnchor,
        pos: Long,
    ): TimelinePage? {
        var failures = 0
        while (true) {
            try {
                return api.syncTimeline(sessionId, lane, generation, anchor, pos, window)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (error is RiffetHttpException && (error.status == 409 || error.code == GENERATION_CHANGED_CODE)) return null
                failures += 1
                if (error is RiffetUnauthenticatedException || failures >= PAGE_ATTEMPTS) throw error
                delay(PAGE_RETRY_MILLIS shl (failures - 1))
            }
        }
    }

    private fun cancelExpansions() {
        val lane = main ?: return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lock.withLock { lane.rows.expansions.cancelExpansions() }
            val children = lanesLock.withLock { lanes.values.filter { it.owner === lane } }
            for (child in children) child.lock.withLock { child.rows.expansions.cancelExpansions() }
        }
    }

    suspend fun holdExpandedRow(key: String, toolCallId: String? = null) {
        val lane = main ?: return
        val child = if (toolCallId == null) null else lanesLock.withLock {
            lanes[toolCallId]?.takeIf { it.owner === lane }
        } ?: return
        // A cell can reappear before the host's wake callback. Wait for the same
        // visit to resume instead of losing its one admission or reading in background.
        if (hooks.paused()) core.state.first { !hooks.paused() || main !== lane || hooks.unauthenticated.value }
        val rows = child?.rows ?: lane.rows
        rows.expansions.follow(
            key, child?.lock ?: lock, child?.view ?: core.state,
            active = { main === lane && child?.retired != true && !hooks.unauthenticated.value },
            expand = { expandRow(lane, child, key) },
            onEviction = { publishExpansion(lane, child, requested = false) },
        )
    }

    suspend fun expandRow(key: String): Boolean {
        return expandRow(main ?: return false, null, key)
    }

    private suspend fun publishExpansion(lane: MainLane, child: ChildLane?, requested: Boolean) {
        if (child == null) publishLocked(core.value.dial, lane, requested)
        else withContext(background) { child.publish(requested) }
    }

    private suspend fun expandRow(lane: MainLane, child: ChildLane?, key: String): Boolean {
        val rows = child?.rows ?: lane.rows
        return rows.expansions.expand(
            key, scope, child?.lock ?: lock,
            active = { main === lane && child?.retired != true && !hooks.paused() && !hooks.unauthenticated.value &&
                (child != null || lane.interactionGeneration?.let { it == rows.window.generation } != false) },
            fetch = { row, version ->
                try {
                    val text = api.sessionBlob(lane.sessionId, version.blob.blobRef)
                    withContext(background) { expandedRow(row, text) }
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Throwable) {
                    log("sync blob failed ${error::class.simpleName}: ${error.message}")
                    null
                }
            },
            publish = { publishExpansion(lane, child, requested = true) },
        )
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
                    if (lane.initialRead != null) return@withLock null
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
                ?: ChildLane(owner, toolCallId).also { fresh -> lanes.put(toolCallId, fresh)?.stopLocked() }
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
                        child.stopLocked()
                    }
                }
            }
        }
    }

    /** The rows before [toolCallId]'s oldest; a no-op unless its lane is open. */
    fun loadOlderLane(toolCallId: String) = pageChildLane(toolCallId, PageMode.BEFORE)

    /** The rows after [toolCallId]'s newest while away from its tail. */
    fun loadNewerLane(toolCallId: String) = pageChildLane(toolCallId, PageMode.FROM)

    /** Reports which end of [toolCallId]'s window the reader is nearer to, guiding eviction. */
    fun setLaneReaderAtEnd(toolCallId: String, atEnd: Boolean) {
        val owner = main ?: return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val child = lanesLock.withLock { lanes[toolCallId]?.takeIf { it.owner === owner } } ?: return@launch
            child.lock.withLock { child.rows.window.updateReaderAtEnd(atEnd) }
        }
    }

    /** Returns [toolCallId]'s lane to its newest rows over HTTP while keeping its stream open. */
    fun jumpToLatestLane(toolCallId: String) {
        val owner = main ?: return
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val request = coroutineContext[Job]
            val child = lanesLock.withLock {
                if (hooks.unauthenticated.value || hooks.paused() || main !== owner) return@launch
                val lane = lanes[toolCallId]?.takeIf { it.owner === owner } ?: return@launch
                lane.cancelPagingLocked()
                lane.jumpJob = request
                lane
            }
            var began = false
            var markedLoading = false
            try {
                val target = child.lock.withLock {
                    val rows = child.rows.window
                    if (!rows.hasAfter) return@withLock null
                    val generation = rows.generation
                    if (generation == null || child.rows.generationStale) {
                        child.rows.forgetCursor()
                        return@withLock LatestTarget.Redial
                    }
                    rows.beginPage()
                    began = true
                    LatestTarget.Http(generation, child.rows.windowEpoch)
                } ?: return@launch
                if (target is LatestTarget.Redial) {
                    lanesLock.withLock {
                        if (main === owner && lanes[toolCallId] === child && child.jumpJob === request) child.restart()
                    }
                    return@launch
                }
                target as LatestTarget.Http
                lanesLock.withLock {
                    if (main !== owner || lanes[toolCallId] !== child || child.jumpJob !== request) return@launch
                    markedLoading = true
                    child.setLoading(newer = true)
                }
                val page = try {
                    fetchPage(child.sessionId, child.lane, target.generation, TimelineAnchor.BEFORE, MAX_LATEST_POS)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Throwable) {
                    if (error.rejectsDevice()) hooks.signedOut()
                    null
                }
                if (page == null) {
                    val shouldRestart = child.lock.withLock {
                        if (began) { child.rows.window.endPage(); began = false }
                        child.rows.window.hasAfter.also { if (it) child.rows.forgetCursor() }
                    }
                    if (shouldRestart) {
                        lanesLock.withLock {
                            if (main === owner && lanes[toolCallId] === child && child.jumpJob === request) child.restart()
                        }
                    }
                    return@launch
                }
                val stillActive = lanesLock.withLock { main === owner && lanes[toolCallId] === child && child.jumpJob === request }
                if (!stillActive) return@launch
                child.lock.withLock {
                    if (child.rows.windowEpoch != target.windowEpoch || page.generation != child.rows.window.generation) return@launch
                    withContext(background) {
                        val merged = child.rows.page(PageMode.LATEST, page)
                        if (began) { child.rows.window.endPage(); began = false }
                        if (merged.applied) child.publish(requested = true)
                    }
                }
            } finally {
                if (began) {
                    withContext(NonCancellable) { child.lock.withLock { child.rows.window.endPage() } }
                }
                withContext(NonCancellable) {
                    lanesLock.withLock {
                        if (child.jumpJob === request) {
                            child.jumpJob = null
                            if (markedLoading) child.setLoading(newer = false)
                        }
                    }
                }
            }
        }
    }

    private fun pageChildLane(toolCallId: String, mode: PageMode) {
        val owner = main ?: return
        val before = mode == PageMode.BEFORE
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val request = coroutineContext[Job]
            val child = lanesLock.withLock {
                if (hooks.unauthenticated.value || hooks.paused() || main !== owner) return@launch
                val lane = lanes[toolCallId]?.takeIf { it.owner === owner } ?: return@launch
                if (lane.jumpJob?.isActive == true) return@launch
                val viewNow = lane.view.value
                if (before && (lane.beforeJob?.isActive == true || viewNow.olderError != null)) return@launch
                if (!before && (lane.afterJob?.isActive == true || viewNow.newerError != null)) return@launch
                lane
            }
            var began = false
            var registered = false
            try {
                // Verify window eligibility under `child.lock` BEFORE mutating loading flags under `lanesLock`
                // so a no-op edge probe never toggles `loading*` and causes a recomposition spin loop.
                val target = child.lock.withLock {
                    if (child.rows.generationStale) return@withLock null
                    val rows = child.rows.window
                    val generation = rows.generation ?: return@withLock null
                    val pos = if (before) {
                        if (rows.olderFull && rows.readerAtEnd == true) return@withLock null
                        rows.firstPos.takeIf { rows.hasBefore }
                    } else {
                        if (rows.newerFull && rows.readerAtEnd == false) return@withLock null
                        rows.lastPos.takeIf { rows.hasAfter }
                    } ?: return@withLock null
                    rows.beginPage()
                    began = true
                    PageTarget(generation, pos, child.rows.windowEpoch)
                } ?: return@launch
                val accepted = lanesLock.withLock {
                    if (hooks.unauthenticated.value || hooks.paused() || main !== owner || lanes[toolCallId] !== child) return@withLock false
                    if (child.jumpJob?.isActive == true) return@withLock false
                    if (before && (child.beforeJob?.isActive == true || child.view.value.olderError != null)) return@withLock false
                    if (!before && (child.afterJob?.isActive == true || child.view.value.newerError != null)) return@withLock false
                    if (before) {
                        child.beforeJob = request
                        historyLane = child
                        _loadingLane.value = toolCallId
                        child.setLoading(older = true)
                    } else {
                        child.afterJob = request
                        child.setLoading(newer = true)
                    }
                    registered = true
                    true
                }
                if (!accepted) return@launch
                val anchor = if (before) TimelineAnchor.BEFORE else TimelineAnchor.FROM
                var page = fetchPage(child.sessionId, child.lane, target.generation, anchor, target.pos)
                if (page == null) {
                    child.lock.withLock {
                        if (child.rows.window.generation == target.generation) child.rows.markGenerationStale()
                    }
                    return@launch
                }
                if (!before && page.hasAfter && page.rows.all { it.pos <= target.pos }) {
                    page = fetchPage(child.sessionId, child.lane, target.generation, TimelineAnchor.FROM, target.pos + 1)
                    if (page == null) {
                        child.lock.withLock {
                            if (child.rows.window.generation == target.generation) child.rows.markGenerationStale()
                        }
                        return@launch
                    }
                }
                val stillActive = lanesLock.withLock {
                    main === owner && lanes[toolCallId] === child && (if (before) child.beforeJob === request else child.afterJob === request)
                }
                if (!stillActive) return@launch
                child.lock.withLock {
                    val rows = child.rows.window
                    if (child.rows.windowEpoch != target.windowEpoch || page.generation != rows.generation) return@launch
                    val currentAnchor = if (before) rows.firstPos else rows.lastPos
                    if (currentAnchor != target.pos) return@launch
                    withContext(background) {
                        val merged = child.rows.page(mode, page)
                        if (began) { rows.endPage(); began = false }
                        if (merged.applied && !merged.full && (merged.added > 0 || merged.edgeChanged)) {
                            child.publish(requested = true)
                        }
                    }
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                lanesLock.withLock {
                    val validJob = registered && (if (before) child.beforeJob === request else child.afterJob === request)
                    if (main !== owner || !validJob) return@launch
                    val message = syncFailureText(error)
                    if (before) {
                        _laneError.value = message
                        child.view.update { it.copy(olderError = message) }
                    } else {
                        child.view.update { it.copy(newerError = message) }
                    }
                }
                // Signing out retires every child and takes lanesLock again.
                if (error.rejectsDevice()) hooks.signedOut()
            } finally {
                if (began) {
                    withContext(NonCancellable) { child.lock.withLock { child.rows.window.endPage() } }
                }
                if (registered) {
                    withContext(NonCancellable) {
                        lanesLock.withLock {
                            if (before && child.beforeJob === request) {
                                child.beforeJob = null
                                child.setLoading(older = false)
                                recomputeLoadingLaneLocked()
                            } else if (!before && child.afterJob === request) {
                                child.afterJob = null
                                child.setLoading(newer = false)
                            }
                        }
                    }
                }
            }
        }
    }

    fun clearLaneError(toolCallId: String? = null) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lanesLock.withLock {
                if (toolCallId == null) {
                    _laneError.value = null
                    lanes.values.forEach { child -> child.view.update { it.copy(olderError = null, newerError = null) } }
                } else {
                    lanes[toolCallId]?.let { child ->
                        if (historyLane === child) _laneError.value = null
                        child.view.update { it.copy(olderError = null, newerError = null) }
                    }
                }
            }
        }
    }

    private fun recomputeLoadingLaneLocked() {
        _loadingLane.value = lanes.values.firstOrNull { it.beforeJob?.isActive == true }?.toolCallId
    }

    /** Retire old visits on navigation, and all visits on sign-out. */
    private fun releaseLanes(includeCurrent: Boolean = false) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lanesLock.withLock {
                val gone = lanes.filterValues { includeCurrent || it.owner !== main }
                gone.forEach { (key, lane) ->
                    lanes.remove(key)
                    lane.stopLocked()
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
        @kotlin.concurrent.Volatile var retired = false
        var job: Job? = null
        var beforeJob: Job? = null
        var afterJob: Job? = null
        var jumpJob: Job? = null
        var currentDial: SyncDial? = null
        private var items = HashMap<String, CachedItem>()

        /** Must be called under [lanesLock]. */
        fun cancelPagingLocked() {
            beforeJob?.cancel()
            beforeJob = null
            afterJob?.cancel()
            afterJob = null
            jumpJob?.cancel()
            jumpJob = null
            view.update { it.copy(loading = false, loadingOlder = false, loadingNewer = false, olderError = null, newerError = null) }
            if (historyLane === this) _laneError.value = null
            recomputeLoadingLaneLocked()
        }

        /** Must be called under [lanesLock]. */
        fun pauseLocked() {
            job?.cancel()
            job = null
            currentDial = null
            cancelPagingLocked()
        }

        fun restart() {
            pauseLocked()
            start()
        }

        fun setLoading(older: Boolean? = null, newer: Boolean? = null) {
            view.update { current ->
                val nextOlder = older ?: current.loadingOlder
                val nextNewer = newer ?: current.loadingNewer
                current.copy(loading = nextOlder || nextNewer, loadingOlder = nextOlder, loadingNewer = nextNewer)
            }
        }

        fun start() {
            if (hooks.paused() || hooks.unauthenticated.value) return
            view.update { if (it.error == null) it else it.copy(error = null) }
            job = scope.launch {
                try {
                    redialOnOverflow {
                        val cursor = lock.withLock { rows.applied }
                        val dial = SyncDial(this, api.syncStream(sessionId, lane, window, cursor), background)
                        lanesLock.withLock {
                            currentCoroutineContext().ensureActive()
                            currentDial = dial
                        }
                        try {
                            dial.consume { frame ->
                                val resetPaging = lock.withLock {
                                    withContext(background) {
                                        var shouldReset = false
                                        val changed = when (frame) {
                                            is SyncFrame.Hello -> rows.hello(frame).let { false }
                                            is SyncFrame.Snapshot -> rows.snapshot(frame).also { complete ->
                                                if (complete) shouldReset = true
                                            }
                                            is SyncFrame.Rows -> rows.rows(frame)
                                            is SyncFrame.Reset -> {
                                                rows.reset()
                                                shouldReset = true
                                                false
                                            }
                                            else -> false
                                        }
                                        if (changed) publish()
                                        shouldReset
                                    }
                                }
                                if (resetPaging) {
                                    lanesLock.withLock { if (currentDial === dial) cancelPagingLocked() }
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
                        currentCoroutineContext().ensureActive()
                        if (main !== owner || lanes[toolCallId] !== this@ChildLane) return@launch
                        view.update { it.copy(error = syncFailureText(error)) }
                    }
                    if (error.rejectsDevice()) hooks.signedOut()
                }
            }
        }

        /** Must be called under [lanesLock]. */
        fun stopLocked() {
            retired = true
            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                lock.withLock { rows.expansions.cancelExpansions() }
            }
            pauseLocked()
            if (historyLane === this) {
                historyLane = null
                _laneError.value = null
            }
        }

        /** Builds and publishes rows on the background context while [lock] is held. */
        fun publish(requested: Boolean = false) {
            val built = ArrayList<TimelineItem>()
            val cached = HashMap<String, CachedItem>()
            rows.expansions.prune()
            for (preview in rows.window.list) {
                val row = rows.expansions.full(preview) ?: preview
                val held = items[row.key]
                val item = if (held != null && held.row === row) held.item else timelineItem(row, sessionId) ?: continue
                built += item
                cached[row.key] = CachedItem(row, null, item)
            }
            items = cached
            view.update {
                it.copy(
                    items = built,
                    loaded = true,
                    hasBefore = rows.window.hasBefore,
                    hasAfter = rows.window.hasAfter,
                    transcriptRevision = it.transcriptRevision + if (requested) 1 else 0,
                )
            }
        }
    }

    private class PageTarget(val generation: String, val pos: Long, val windowEpoch: Long)

    private sealed interface LatestTarget {
        data object Redial : LatestTarget
        class Http(val generation: String, val windowEpoch: Long) : LatestTarget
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
private const val GENERATION_CHANGED_CODE = "SYNC_GENERATION_CHANGED"
private const val OUTLINE_STORED = 50
/** Matches Web's `Number.MAX_SAFE_INTEGER`: `GET /timeline?before=<MAX_LATEST_POS>` returns the lane's newest page. */
private const val MAX_LATEST_POS = 9_007_199_254_740_991L

private const val PAGE_ATTEMPTS = 3
private const val PAGE_RETRY_MILLIS = 1_000L

/**
 * What a failed sync tells the reader. An HTTP error and a server's refusal carry text the catalogs
 * localise; a transport exception's message (a socket or TLS diagnostic) is for the log, not the page.
 */
internal fun syncFailureText(error: Throwable): String = when (error) {
    is RiffetHttpException -> error.message
    is SyncRejectedException -> L10n.serverError(error.code, error.params, error.message.orEmpty())
    else -> L10n.uiText("sync.serverUnreachable")
}.ifBlank { L10n.uiText("sync.connectionFailed") }

/** Keep [previous]'s list identity when every item instance is unchanged, avoiding redundant presentation passes. */
private fun List<TimelineItem>.reuseIfUnchanged(previous: List<TimelineItem>): List<TimelineItem> {
    if (size != previous.size) return this
    for (index in indices) if (this[index] !== previous[index]) return this
    return previous
}
