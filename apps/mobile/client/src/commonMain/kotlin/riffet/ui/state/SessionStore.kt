package riffet.ui.state

import riffet.shared.SessionDeletionPreview
import riffet.shared.sessionDeletion
import riffet.shared.queryPlugin
import riffet.shared.ClientPerf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import riffet.shared.RiffetNetworkException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import riffet.contracts.AppSettings
import riffet.contracts.Attachment
import riffet.contracts.AgentIds
import riffet.contracts.AgentMember
import riffet.contracts.AgentMention
import riffet.contracts.NativeBackendId
import riffet.i18n.L10n
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeSlashCatalog
import riffet.contracts.NativeInteractionResponse
import riffet.contracts.NativeInteractionResult
import riffet.contracts.NativeContext
import riffet.contracts.NativeHistoryState
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.OutputRate
import riffet.contracts.Project
import riffet.contracts.Run
import riffet.contracts.RunMetrics
import riffet.contracts.RunState
import riffet.contracts.ExternalSessionImport
import riffet.contracts.Session
import riffet.contracts.SessionControlSnapshot
import riffet.contracts.SessionBlockage
import riffet.contracts.SessionBlockageAction
import riffet.shared.nativeRuntimeAction
import riffet.shared.endNativeRuntimeForRelease
import riffet.shared.releaseTerminalHoldForBlockage
import riffet.shared.checkNativeRun
import riffet.contracts.WorkbenchEvent
import riffet.cache.createLocalFiles
import riffet.cache.IndexHit
import riffet.cache.ListCache
import riffet.cache.TimelineCache
import riffet.cache.platformSyncWindow
import riffet.core.StoredSubagent
import riffet.core.standing
import riffet.core.TimelineItem
import riffet.shared.AppLog
import riffet.shared.SessionUpdate
import riffet.shared.PromptContextReference
import riffet.shared.fileReferences
import riffet.shared.sessionReferences
import riffet.shared.StreamConnection
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.NativeMessageInput
import riffet.shared.NativeSessionCreateInput
import riffet.shared.AttachmentRef
import riffet.shared.DiscussionCreateInput
import riffet.shared.createDiscussion
import riffet.ui.composer.newClientId
import riffet.ui.composer.outboxIO
import riffet.ui.composer.NativeSessionCreationOutbox
import riffet.ui.composer.PendingSessionCreation
import riffet.ui.composer.NativeSendOutbox
import riffet.ui.composer.OutboxEntry
import riffet.ui.composer.OutboxStore
import riffet.ui.composer.UploadableAttachment
import riffet.ui.composer.UploadableFile
import riffet.ui.composer.UploadProgress
import riffet.shared.uploadFile
import riffet.ui.composer.createOutboxStore
import riffet.ui.home.ServerScopeKind
import riffet.ui.timeline.platformNowMillis
import riffet.shared.StartSessionResult
import riffet.shared.restartSession
import riffet.shared.startSession
import riffet.ui.session.SessionDetailController
import riffet.shared.sessionBlob
import riffet.shared.sessionCatalog
import riffet.shared.agentSlashCatalog
import riffet.shared.stopNativeActivity
import riffet.shared.SessionLane
import riffet.shared.sessionLanes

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
 * Native hosts observe the current [StoreState] and issue commands through this store.
 * [SessionSync] owns the open lanes, v3 cursors, paging and their device copy. [SessionLists]
 * owns bootstrap, push revisions, fallback polls and list persistence for each server.
 * [SessionComposer] persists each command before sending and reconciles uncertain deliveries
 * with the stream. Writers check the opening epoch or subscription dial before applying results.
 */
class SessionStore(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    outboxStore: OutboxStore = createOutboxStore(api.baseUrl),
    private val background: CoroutineContext = Dispatchers.Default,
    creationOutbox: NativeSessionCreationOutbox? = null,
    timelineCache: TimelineCache? = null,
    listCache: ListCache? = null,
    backgroundWork: BackgroundWork = BackgroundWork.Direct,
    deferIndexRepair: ((suspend () -> Unit) -> Unit)? = null,
    /**
     * Whether the server answers, moving its route when it answers elsewhere; the host passes
     * [riffet.shared.RiffetConnection.reach]. Without one, the installed address is asked.
     */
    probe: (suspend () -> Boolean)? = null,
    routingOwner: SessionStore? = null,
    onPeerUnlinked: (String) -> Unit = {},
) {

    private val creations by lazy { creationOutbox ?: NativeSessionCreationOutbox(createLocalFiles(), api.baseUrl) }


    /**
     * The single state of the open conversation. Every public flow below is a projection of it, and
     * every writer (stream frames, HTTP answers, user actions) goes through its reducer carrying the
     * [StoreState.epoch] or [StoreState.dial] it started in; see [StoreState].
     */
    private val core = StateStore()

    val selected: StateFlow<Session?> = Projection(core.state) { it.selected }

    /**
     * True once the server has answered 401: this device's token was revoked or is not one it
     * issued. Nothing redials or re-polls after that — it would keep the phone awake retrying a
     * credential that will never work — and only a new pairing, which installs a new store, helps.
     */
    private val _unauthenticated = MutableStateFlow(false)
    val unauthenticated: StateFlow<Boolean> = _unauthenticated.asStateFlow()

    /**
     * The one judge of whether the server is there (docs/MOBILE.md「连接状态」). Streams and reads report
     * to it; the host reports the network and the app's lifecycle.
     */
    val reachability: ServerReachability = ServerReachability(
        scope,
        probe ?: { api.answers() },
        // An answer after a failure: the open stream and the list catch up now, not after their backoff. Dispatched,
        // so a stream reporting itself live has recorded that before the wake looks at it.
        onRecovered = { scope.launch { if (!paused) wake() } },
    )

    private val _unlinkedSession = MutableSharedFlow<String>(extraBufferCapacity = 1)
    private val lists: SessionLists = SessionLists(
        api = api,
        scope = scope,
        background = background,
        cache = listCache,
        core = core,
        unauthenticated = _unauthenticated,
        signedOut = ::signedOut,
        prefetcher = timelineCache?.let { SessionPrefetch(api, it, core, background, backgroundWork, _unauthenticated, ::signedOut) },
        onRemoved = { removed(it) },
        routingOwner = routingOwner?.lists,
        onPeerUnlinked = { serverId ->
            closeUnlinkedSession(serverId)
            onPeerUnlinked(serverId)
        },
        onReached = { reachability.reached() },
        onUnreachable = { reachability.failed("list") },
    )
    val list: StateFlow<SessionListState> = lists.list
    val listPresentation: StateFlow<SessionListPresentation> get() = lists.presentation

    /** What the session list shows about its connection; see [listView]. */
    val listConnection: StateFlow<ConnectionView> = Derived(reachability.state, lists.list) { reach, state ->
        listView(reach, state, reachability.lastReachedAt)
    }

    /** Close the page only. Unlinking does not delete a conversation or its unsent drafts. */
    val unlinkedSession: SharedFlow<String> = _unlinkedSession.asSharedFlow()

    private val _removedSessions = MutableSharedFlow<List<String>>(extraBufferCapacity = 8)

    /** Conversations deleted on the server, by this device or another: a page, window or route showing one closes. */
    val removedSessions: SharedFlow<List<String>> = _removedSessions.asSharedFlow()

    val timeline: StateFlow<List<TimelineItem>> = Projection(core.state, sameRef = true) { it.timeline }

    /** The open session, whether it has loaded and its rows, from one snapshot: combining the separate flows can pair a loaded flag with the rows from before it. */
    val openedTimeline: StateFlow<OpenedTimeline> = Projection(core.state) {
        OpenedTimeline(it.selected?.id, it.loaded, it.timeline, it.transcriptRevision, it.hasNewerHistory, it.epoch)
    }

    /** Single atomic snapshot for [riffet.ui.timeline.TimelinePresenter] so `timeline`, `queued`, `working` and `status` never tear. */
    internal val presenterSnapshot: StateFlow<PresenterSnapshot> = Projection(core.state, project = PresenterSnapshot::from)
    val status: StateFlow<NativeStatus?> = Projection(core.state) { it.status }

    /**
     * The server's control snapshot for the open session. Null until hello or a `control` frame.
     * Queue membership, stop, steer, and per-item actions read this when it is present.
     */
    val control: StateFlow<SessionControlSnapshot?> = Projection(core.state) { it.control }
    val blockage: StateFlow<SessionBlockage?> = Projection(core.state) { it.control?.blockage }
    val blockageActionPending: StateFlow<Boolean> = Projection(core.state) { it.blockageActionPending }

    /** The stream owns blockage; a request never publishes a second control snapshot. */
    @Throws(Exception::class)
    suspend fun runBlockageAction(blockage: SessionBlockage, action: SessionBlockageAction) {
        val opened = core.value
        val sessionId = opened.sessionId ?: return
        val epoch = opened.epoch
        val observation = opened.blockageObservation
        val key = listOf(blockage.id, action.kind, action.token)
        val requestKey = key + observation.toString()
        val check = action.kind == "check-status"
        if (L10n.blockageActionTitle(action.kind) == null || action.kind == "open-terminal") return
        if (blockage.deadline != null || blockage.id.isBlank() || action.token.isBlank()) return
        if ((check || action.kind == "end-runtime") && blockage.target?.runId.isNullOrBlank()) return
        if (!core.tryUpdate { current ->
            val live = current.control?.blockage
            val offered = live?.actions?.contains(action) == true || check && live?.actions?.any {
                it.kind == "end-runtime" && it.token == action.token
            } == true
            if (current.epoch != epoch || current.blockageObservation != observation || current.connection !is RiffetConnectionState.Live || live != blockage ||
                !offered || current.blockageActionPending || !check && current.blockageCompletedAction == key) null
            else current.copy(blockageActionPending = true, blockageActionKey = requestKey)
        }) return
        try {
            when (action.kind) {
                "end-runtime" -> api.endNativeRuntimeForRelease(sessionId, blockage.target!!.runId!!, action.token)
                "return-after-terminal-exit" -> api.releaseTerminalHoldForBlockage(sessionId, action.token)
                "check-status" -> api.checkNativeRun(sessionId, blockage.target!!.runId!!)
                else -> api.nativeRuntimeAction(sessionId, action.kind, action.token)
            }
            if (!check) core.reduce(epoch) { if (it.blockageActionKey == requestKey) it.copy(blockageCompletedAction = key) else it }
        } catch (cancellation: CancellationException) {
            core.reduce(epoch) { if (it.blockageActionKey == requestKey) it.copy(blockageActionKey = null, blockageActionPending = false) else it }
            throw cancellation
        } catch (failure: Throwable) {
            if (failure is RiffetHttpException && failure.status == 409) {
                // SessionSync applies the fresh hello through its existing revision fence.
                if (core.value.epoch == epoch && core.value.blockageObservation == observation && core.value.control?.blockage == blockage) retry()
            } else {
                core.reduce(epoch) { if (it.blockageActionKey == requestKey) it.copy(blockageActionKey = null, blockageActionPending = false) else it }
                if (core.value.epoch == epoch && core.value.blockageObservation == observation && core.value.control?.blockage == blockage) throw failure
            }
        } finally {
            core.reduce(epoch) { if (it.blockageActionKey == requestKey) it.copy(blockageActionPending = false,
                blockageActionKey = null) else it }
        }
    }

    val runs: StateFlow<List<Run>> = Projection(core.state) { it.runs }

    /**
     * Follow-ups waiting for their turn. With a [control] snapshot this is
     * `inbox` entries whose placement is `queued` (a `sending` entry, including a new session's first
     * message, stays out). Without one, it is [messagePlace]: accepted ones, and while the session
     * works, ones still submitting, whose dock actions wait for the server ([inQueue]).
     */
    val queued: StateFlow<List<Run>> = Projection(core.state) { it.queued }

    /** Whether the foreground has a turn or needs attention. The control snapshot wins when live. */
    val working: StateFlow<Boolean> = Projection(core.state) { it.isWorking() }

    /** Sends whose HTTP result is unknown; the composer offers a same-request retry for these. */
    val uncertain: StateFlow<List<Run>> = Projection(core.state) { it.uncertain }

    /**
     * The model's rolling output speed, apart from [status] and [openSession] because it changes many
     * times a second while a turn streams. Null while disconnected: a rate cannot age without a stream.
     */
    val outputRate: StateFlow<OutputRate?> = Projection(core.state) { it.status?.outputRate }

    private val interactions = SessionInteractions(api = api, core = core)
    val interaction: StateFlow<NativeInteraction?> = Projection(core.state) { it.interaction }
    val interactionState: StateFlow<SessionInteractionState> = Projection(core.state) { it.toInteractionState() }

    private val composer = SessionComposer(
        api = api,
        scope = scope,
        outbox = NativeSendOutbox(outboxStore),
        core = core,
        list = lists.list,
        interactions = interactions,
        captureTarget = { id ->
            // Pairing can be revoked while a reply is waiting for the outbox write.
            val current = lists.captureTarget(id)
            fun() = !unauthenticated.value && current()
        },
        defaultSteerTarget = ::defaultSteerTarget,
    )
    val sendState: StateFlow<ComposerSendState> = Projection(core.state) { it.composerState() }
    val canStopStartingRun: StateFlow<Boolean> = Projection(core.state) { it.startingStopRun() != null }

    private val _listsPushed = MutableStateFlow(false)

    /** The lists stream is live ([ListsFeed]): the server pushes list changes, so polling only backs it up. */
    val listsPushed: StateFlow<Boolean> = _listsPushed.asStateFlow()

    internal fun setListsPushed(live: Boolean) {
        _listsPushed.value = live
    }

    val connection: StateFlow<RiffetConnectionState> = Projection(core.state) { it.connection }

    /** What the open conversation shows about its connection; see [conversationView]. */
    val connectionView: StateFlow<ConnectionView> = Derived(reachability.state, core.state) { reach, state ->
        conversationView(reach, state.connection, state.cachedAt, reachability.lastReachedAt)
    }

    /** The streams were stopped on purpose ([pause]); [wake] dials them again. */
    private var paused = false

    /**
     * The open session's live state as one atomic snapshot: [selected], [interaction], [queued],
     * [uncertain], [runs], [status] (without its output rate), [working], [connection], [sendState],
     * [history], [loadingHistory], [historyError], [cachedAt], [context], [loaded], [control] and [subagents].
     * It is a projection of the single state, so every field belongs to the same moment.
     */
    val openSession: StateFlow<OpenSessionState> = Projection(core.state) { it.toOpenSession() }

    /**
     * Token speeds reported live by `metrics` frames, keyed by run id.
     *
     * The stream sends a `run` aggregate with each step, and the server also persists the settled
     * aggregate on the Run; this map is the live half, so a turn's speed appears while it is still
     * running instead of only after the next `runs` snapshot.
     */
    private val _liveMetrics = MutableStateFlow<Map<String, RunMetrics>>(emptyMap())
    val liveMetrics: StateFlow<Map<String, RunMetrics>> = _liveMetrics.asStateFlow()

    /**
     * Context-window occupancy, or null when the backend does not report it.
     *
     * The stream is the only source: there is no HTTP endpoint for this, and the server sends a
     * `context` frame on every connect. A backend that cannot measure its own window simply never
     * sends one, so null means "unknown", never "empty" — the meter must render nothing rather than
     * a ring at zero.
     */
    val context: StateFlow<NativeContext?> = Projection(core.state) { it.context }

    /** True once the open session has received its first `reset`; an empty transcript can be real. */
    val loaded: StateFlow<Boolean> = Projection(core.state) { it.loaded }

    /**
     * When the transcript on screen was last confirmed by the server, while it is still the stored
     * copy; null once this connection's reset has brought it up to date.
     */
    val cachedAt: StateFlow<Long?> = Projection(core.state) { it.cachedAt }

    /** Every list read, with the transitions since the one before; see [pollSessions]. */
    val activity: SharedFlow<SessionActivity> = lists.activity

    /** Where the older part of the transcript starts; the stream only sends its newest rows. */
    val history: StateFlow<NativeHistoryState?> = Projection(core.state) { it.history }

    /** The resident history window ends before the conversation's newest rows. */
    val hasNewerHistory: StateFlow<Boolean> = Projection(core.state) { it.hasNewerHistory }

    val loadingHistory: StateFlow<Boolean> = Projection(core.state) { it.loadingHistory }

    /** True while a newer-history page (`loadNewer`) is being fetched for the open conversation. */
    val loadingNewerHistory: StateFlow<Boolean> = Projection(core.state) { it.loadingNewerHistory }

    /** Set when an older page failed; reaching the top stops retrying until [retryHistory]. */
    val historyError: StateFlow<String?> = Projection(core.state) { it.historyError }

    /** Set when a newer page failed; reaching the bottom stops retrying until [retryNewerHistory]. */
    val newerHistoryError: StateFlow<String?> = Projection(core.state) { it.newerHistoryError }

    private val timelines: TimelineCache? = timelineCache

    /** The open conversation's sync (docs/SYNC-V3.md): its lanes, their device copy, paging and jumps. */
    private val sync: SessionSync = SessionSync(
        api = api,
        scope = scope,
        background = background,
        core = core,
        cache = timelines,
        window = timelines?.window ?: platformSyncWindow,
        hooks = SyncHooks(
            pendingEntries = { composer.pendingEntries(it) },
            upsertEntries = { composer.upsertEntries(it) },
            observeStops = composer::observeStops,
            applySession = { applySession(it) },
            signedOut = { signedOut() },
            unauthenticated = _unauthenticated,
            liveMetrics = _liveMetrics,
            paused = { paused },
            activityStamp = { id -> lists.list.value.sessions.firstOrNull { it.id == id }?.activityStamp() },
            deleted = { id -> lists.removeLocally(listOf(id)) },
            conversationChanged = { find.close() },
            reached = { reachability.reached() },
            failed = { reachability.failed("sync") },
        ),
    )


    /** Find within the open conversation (shared state machine); closes when another conversation opens. */
    val find: SessionFind = SessionFind(api, scope, sync)

    val subagents: StateFlow<List<StoredSubagent>> = Projection(core.state) { it.subagents }
    val loadingSubagent: StateFlow<String?> = sync.loadingLane
    val subagentError: StateFlow<String?> = sync.laneError

    private val _subagentLanes = MutableStateFlow<SubagentLanes?>(null)

    /**
     * The open conversation's subagent lanes, read past the resident window ([refreshSubagentLanes]):
     * [subagents] and the timeline only see the children whose call lies in the window. One
     * conversation's list at a time, replaced by the next read; tagged with the conversation it describes.
     */
    val subagentLanes: StateFlow<SubagentLanes?> = _subagentLanes.asStateFlow()

    /** Reads [subagentLanes] for the open conversation; a failed read keeps the last list. */
    suspend fun refreshSubagentLanes() {
        val sessionId = core.value.sessionId ?: return
        val lanes = try {
            api.sessionLanes(sessionId).filter { it.lane.startsWith("sub:") }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return
        }
        _subagentLanes.value = SubagentLanes(sessionId, lanes)
    }

    /** Sync v3: the server does not speak it, so nothing syncs until the server is updated. Always false for v2. */
    val serverTooOld: StateFlow<Boolean> = sync.serverTooOld

    /** Sync v3: the open conversation's turns, for the outline and jumps past the window; null for v2. */
    val outline: StateFlow<SyncOutlineState?> = sync.outline

    internal val replyVisit: StateFlow<ReplyVisit?> = Projection(core.state) { state ->
        val id = state.sessionId
        val generation = state.history?.generation
        if (id == null || generation == null || state.connection != RiffetConnectionState.Live ||
            state.cachedAt != null) null
        else ReplyVisit(id, state.epoch, state.dial, generation, state.timelineReset)
    }

    /** Sync v3: server-aggregated net file outputs for the whole conversation; null on older servers. */
    val outputs: StateFlow<riffet.contracts.SessionOutputsSummary?> = sync.outputs

    /** Sync v3: rows whose text is a preview, by key, with the full row's size; see [expandRow]. */
    val truncatedRows: StateFlow<Map<String, Long>> = sync.truncated

    /** Sync v3: the open conversation's activities still in progress, including ones past the window. */
    val liveActivities: StateFlow<List<riffet.contracts.NativeActivity>> =
        sync.liveActivities

    /** Sync v3: replaces a truncated row's preview with its full content; false when it cannot be read. */
    @Throws(Exception::class)
    suspend fun expandRow(key: String): Boolean = sync.expandRow(key)

    /** Keep the opened row whole until the UI leaves it or this conversation closes. */
    @Throws(Exception::class)
    suspend fun holdExpandedRow(key: String) = sync.holdExpandedRow(key)

    /** Resolve a visible child detail in its own resident window, even when main has the same key. */
    @Throws(Exception::class)
    suspend fun holdExpandedSubagentRow(toolCallId: String, key: String) = sync.holdExpandedRow(key, toolCallId)

    /** Sync v3: shows the rows around [pos] (a row's `pos`, e.g. an outline turn's `startPos` or a search hit). */
    fun jumpTo(pos: Long) = sync.jumpTo(pos)

    /** Sync v3: the rows after the newest one held, after paging or jumping away from the newest. */
    fun loadNewer() {
        sync.loadNewer()
    }

    /** Sync v3: back to the newest rows after paging or jumping away from them. */
    fun jumpToLatest() {
        sync.jumpToLatest()
    }

    /** Sync v3: reports which end of the resident window the reader is nearer to, guiding eviction. */
    fun setReaderAtEnd(atEnd: Boolean) {
        sync.setReaderAtEnd(atEnd)
    }

    /** [toolCallId]'s subagent lane, streamed while collected. */
    fun lane(toolCallId: String): Flow<LaneView> = sync.lane(toolCallId)

    /** The open session, from the single state. */
    private val openSessionId: String? get() = core.value.sessionId

    /**
     * Hints from a host that a conversation is about to be opened (the pointer rests on its row) or was
     * left for good. The sync reads a stored lane without projecting it, so there is nothing to draw ahead
     * or to drop; the hosts keep offering them.
     */
    fun preload(sessionId: String) = Unit
    fun cancelPreload(sessionId: String) = Unit
    fun forgetWarm(sessionId: String) = Unit

    init {
        // The web's `syncPending` effect (`useNativeSession.ts`): every change to the run list —
        // an optimistic send, the POST's answer, a `runs` frame — is reconciled into the timeline,
        // so a sent message shows at the end at once instead of waiting for the CLI to echo it
        // into its transcript (which, behind a running turn, can take minutes).
        scope.launch {
            core.state.map { it.runs }.distinctUntilChanged().collect { sync.runsChanged() }
        }
        // The composer's stop button follows this.
        scope.launch { working.collect { log("working $it") } }
        // Search is the least urgent work on the device: the index catches up only once saves have
        // paused, so a streaming turn or a session being opened never shares a moment with it.
        timelines?.let { stored ->
            scope.launch {
                val repair = suspend { stored.indexMissing() }
                if (deferIndexRepair == null) indexQuietly(repair) else deferIndexRepair(repair)
                stored.indexChanges.collectLatest { revision ->
                    if (revision == 0L) return@collectLatest
                    delay(INDEX_DELAY_MILLIS)
                    indexQuietly {
                        while (backgroundWork.run(BackgroundWork.Slice.INDEX_WRITE) { stored.indexOne() }) {
                            // Re-enter admission between documents, outside the index and cache locks.
                        }
                    }
                }
            }
        }
    }

    /** Messages on the device that match [query], newest first; see [TimelineCache.search]. */
    @Throws(Exception::class)
    suspend fun searchMessages(query: String, sessionId: String? = null): List<IndexHit> {
        if (query.isBlank()) return emptyList()
        return timelines?.search(query, sessionId = sessionId).orEmpty()
    }

    /** Messages in the supplied sessions of the device's file-backed index, newest first. */
    @Throws(Exception::class)
    suspend fun searchMessagesInSessions(query: String, sessionIds: Set<String>): List<IndexHit> {
        if (query.isBlank()) return emptyList()
        return timelines?.searchInSessions(query, sessionIds).orEmpty()
    }

    /** The index is derived data: a failed pass leaves it behind until the next change. */
    private suspend fun indexQuietly(block: suspend () -> Unit) {
        try {
            block()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
        }
    }

    /* --------------------------------------------------------------------------------------- */
    /* Lists: bootstrap, polling, notifications, metadata writes                                */
    /* --------------------------------------------------------------------------------------- */

    fun applySavedSettings(settings: AppSettings) = lists.applySavedSettings(settings)

    /** Speech belongs to the entry connection, including when reading a linked conversation. */
    internal suspend fun speechQuery(params: kotlinx.serialization.json.JsonObject) =
        api.forServer(null).queryPlugin("riffet.speech-output/synthesize", params)

    /** Voice input for a composer on this server (docs/VOICE.md §7); [scope] runs on the main thread. */
    fun dictation(scope: CoroutineScope, microphone: riffet.ui.composer.DictationMicrophone): riffet.ui.composer.DictationController =
        riffet.ui.composer.DictationController(api, scope, microphone)

    /** Full-duplex voice session on the entry server (`docs/design/full-duplex-voice.md`). */
    fun voice(
        scope: CoroutineScope,
        engine: riffet.ui.voice.VoiceAudioEngine,
        onDictationFinal: ((String) -> Unit)? = null,
    ): riffet.ui.voice.VoiceSessionController =
        riffet.ui.voice.VoiceSessionController(api.forServer(null), engine, scope, onDictationFinal)

    fun invalidateBackendCatalog() = lists.invalidateBackendCatalog()

    /** Loads the project and session lists: the stored copy at once, then the bootstrap endpoint. */
    fun refresh() {
        lists.refresh()
    }

    /**
     * Re-reads the session list after any requested bootstrap has succeeded, retrying it otherwise.
     * The cheap session read tells which conversations started,
     * finished or began waiting. The list follows it, the transitions go to [activity], and the
     * conversations that moved are brought onto the device so a notification opens on content.
     */
    @Throws(Exception::class)
    suspend fun pollSessions() {
        try {
            lists.pollSessions()
        } catch (unreachable: RiffetNetworkException) {
            reachability.failed("poll")
            throw unreachable
        }
    }

    /**
     * The last thing the agent said in [session], for a notification. A conversation that is not
     * open is first brought up to date on the device, so the answer is also there when it is opened.
     */
    @Throws(Exception::class)
    suspend fun latestReply(session: Session): String? {
        if (session.id == openSessionId) return latestReply(core.value.timeline)
        return lists.storedReply(session)
    }

    /** The dialog [sessionId]'s CLI is waiting on; the open conversation answers from its stream. */
    @Throws(Exception::class)
    suspend fun currentInteraction(sessionId: String): NativeInteraction? = interactions.currentInteraction(sessionId)

    /**
     * Answers [sessionId]'s dialog from outside its screen, e.g. a notification button: [action] on
     * the dialog [interactionId] as it was at [revision], with [selectedIds] for a question.
     */
    @Throws(Exception::class)
    suspend fun respondFor(
        sessionId: String,
        interactionId: String,
        revision: String,
        action: String,
        selectedIds: List<String>? = null,
    ): NativeInteractionResult = interactions.respondFor(sessionId, interactionId, revision, action, selectedIds)

    /** Replies from a list row while preserving the interaction card's retry request id. */
    suspend fun respondToInteraction(sessionId: String, response: NativeInteractionResponse): NativeInteractionResult =
        interactions.respondToInteraction(sessionId, response)

    /**
     * Sends [text] to [sessionId] from outside its screen, e.g. a notification's reply field. The
     * outbox rule still holds: an unknown result is kept, and opening the conversation offers the
     * same-request retry. Throws when the server refused it or the result is unknown.
     */
    @Throws(Exception::class)
    suspend fun replyFor(sessionId: String, text: String) = composer.replyFor(sessionId, text)

    /** Shows a failed list action (pin, rename, archive) in the list's error strip. */
    fun reportListError(message: String) = lists.reportListError(message)

    /**
     * Binds a directory on the server host and returns the project for it — the web's
     * `startSessionInDirectory`, which is what lets "start a session" begin anywhere on the Mac
     * rather than only in a directory someone registered from a browser first.
     *
     * The server's `POST /api/projects` is idempotent per canonical path, so choosing a directory
     * that already has a project selects that project instead of creating a second one. An archived
     * one is restored, because the only reason to choose a directory here is to start a session in
     * it. The returned project is folded into the list before this returns, so the caller can select
     * it in the same frame rather than waiting for the next bootstrap.
     */
    @Throws(Exception::class)
    suspend fun openDirectory(path: String): Project = lists.openDirectory(path)

    /** [openDirectory] targeting a specific linked peer ([serverId] null or empty targets the entry server). */
    @Throws(Exception::class)
    suspend fun openDirectory(path: String, serverId: String?): Project = lists.openDirectory(path, serverId)

    /** Register the new checkout on its origin server before the caller can select it. */
    @Throws(Exception::class)
    suspend fun createWorktreeProject(projectId: String, name: String?): Project =
        lists.createWorktreeProject(projectId, name)

    /** Register the new project on the server selected when its history was opened. */
    @Throws(Exception::class)
    suspend fun createHistoryProject(projectId: String, revisionId: String, requestId: String, serverId: String?): Project =
        lists.createHistoryProject(projectId, revisionId, requestId, serverId)

    /** The linked server that owns [objectId] (`projectId` / `sessionId` / `terminalId`), or null for the entry server. */
    fun serverOf(objectId: String?): String? = api.serverOf(objectId)

    /** Re-reads `GET /api/servers` after the entry lists stream announces link changes. */
    fun refreshServers() = lists.refreshServers()

    /** Handles a `changed` revision push from a linked peer's lists stream. */
    fun peerListsChanged(serverId: String, data: String?) = lists.peerListsChanged(serverId, data)

    internal fun peerListIdentity(serverId: String): Any? = lists.peerListIdentity(serverId)

    internal fun replaceLinkedTeamMembers(serverId: String, peerIdentity: Any, members: List<riffet.contracts.LinkedTeamMember>) =
        lists.replaceLinkedTeamMembers(serverId, peerIdentity, members)

    /**
     * Writes session metadata (rename, pin, archive, tags) and folds the server's copy into the list
     * and, when it is the open one, into [selected]. Throws on failure; nothing is guessed locally.
     */
    @Throws(Exception::class)
    suspend fun updateSession(id: String, body: SessionUpdate): Session = lists.updateSession(id, body)

    /** Each bootstrap advertises its own board, even if that board has no tasks yet. */
    fun supportsWorkItems(serverId: String): Boolean = lists.supportsWorkItems(serverId)

    /** Writes a task's status (`PATCH /api/work-items/:id`) and folds the server's copy into the list. */
    @Throws(Exception::class)
    suspend fun updateWorkItemStatus(id: String, status: String): riffet.contracts.WorkItemSummary =
        lists.updateWorkItemStatus(id, status)

    /** Converts a conversation on its own server and applies both copies returned by the server. */
    @Throws(Exception::class)
    suspend fun convertSessionToWorkItem(id: String): Session = lists.convertSessionToWorkItem(id)

    /** Folds a server-returned [Session] into the list and the open session. */
    fun applySession(session: Session) = lists.applySession(session)

    /** A linked server may disappear and be added again while an edit is in flight. */
    fun sessionDetails(id: String, pageScope: CoroutineScope): SessionDetailController {
        val current = lists.captureTarget(id)
        return SessionDetailController(api.forServer(api.serverOf(id)), pageScope, id) { updated ->
            if (!current()) throw CancellationException("Server selection changed")
            if (updated.id == id) lists.applySession(updated, localChange = true)
        }
    }

    @Throws(Exception::class)
    suspend fun resumeSelected(id: String): StartSessionResult = startSelected(id) { startSession(id) }

    @Throws(Exception::class)
    suspend fun restartSelected(id: String, fingerprint: String, address: String) {
        startSelected(id) { restartSession(id, fingerprint, address) }
        retry()
    }

    private suspend fun startSelected(id: String, start: suspend RiffetApi.() -> StartSessionResult): StartSessionResult {
        val epoch = core.value.epoch
        val current = lists.captureTarget(id)
        fun checkSelection() {
            if (!current() || core.value.epoch != epoch || core.value.selected?.id != id) {
                throw CancellationException("Session selection changed")
            }
        }
        checkSelection()
        val result = api.forServer(api.serverOf(id)).start()
        checkSelection()
        result.session?.takeIf { it.id == id }?.let { lists.applySession(it, localChange = true) }
        return result
    }

    /** The conversation is shown in the foreground; call again when its activity moves while it stays shown. */
    fun markSeen(id: String) = lists.markSeen(id)

    /** Mark all as seen, for every conversation this device lists. */
    @Throws(Exception::class)
    suspend fun markAllSeen() = lists.markAllSeen()

    @Throws(Exception::class)
    suspend fun markServerScopeSeen(serverScope: ServerScopeKind, peerId: String?) =
        lists.markServerScopeSeen(serverScope, peerId)

    /** Uploads a read time this device kept before the server had read state. */
    @Throws(Exception::class)
    suspend fun mergeSeen(id: String, activityAt: String) = lists.mergeSeen(id, activityAt)

    /** What deleting [id] would remove (its side chats), and why it cannot be deleted now. */
    @Throws(Exception::class)
    suspend fun deletionPreview(id: String): SessionDeletionPreview = try {
        api.sessionDeletion(id)
    } catch (gone: riffet.shared.RiffetHttpException) {
        // Deleted already (another device): it goes from this one too; the caller still hears why.
        if (gone.status == 410 && gone.code == "SESSION_DELETED") lists.removeLocally(listOf(id))
        throw gone
    }

    /**
     * Deletes [id] and the side chats in [sessionIds] (the preview the user confirmed). Throws on
     * failure, leaving everything as it was; on success every removed id goes from the list, the open
     * page and the device copy, and [removedSessions] says so.
     */
    @Throws(Exception::class)
    suspend fun deleteSession(id: String, sessionIds: List<String>): List<String> = lists.deleteSession(id, sessionIds)

    /** Called for every window before the shared locator forgets the peer. */
    internal fun closeUnlinkedSession(serverId: String) {
        val id = openSessionId?.takeIf { api.serverOf(it) == serverId } ?: return
        closeSelected()
        _unlinkedSession.tryEmit(id)
    }

    /** Invalidate the stream before the linked object's route can disappear. */
    internal fun closeSelected() {
        pendingDiscussion = null
        sync.clear()
        _liveMetrics.value = emptyMap()
        core.update { state ->
            StoreState(
                epoch = state.epoch + 1,
                dial = state.dial + 1,
                inFlight = state.inFlight,
                createdReceipts = state.createdReceipts,
                deliveries = state.deliveries,
            ).withoutOpenDeliveries()
        }
    }

    private fun removed(ids: List<String>) {
        val gone = ids.toSet()
        log("removed ${ids.joinToString(",") { it.take(8) }}")
        if (core.value.sessionId in gone) closeSelected()
        _removedSessions.tryEmit(ids)
        scope.launch(background) {
            for (pending in runCatching { creations.list() }.getOrDefault(emptyList())) if (pending.id in gone) runCatching { creations.remove(pending.id) }
            for (id in ids) runCatching { timelines?.forgetSession(id) }
        }
    }

    /**
     * The web's `createNative`: `POST /api/sessions` with an `initialMessage`, which creates the
     * conversation and submits its first turn atomically. The new session is added to the list.
     */
    @Throws(Exception::class)
    suspend fun createSession(
        projectId: String,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference> = emptyList(),
        agentId: String? = null,
    ): Session = lists.createSession(projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId)

    /** [createSession] that also names the `device:<id>` tool groups the CLI starts with. */
    @Throws(Exception::class)
    suspend fun createSession(
        projectId: String,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
        extensionsOff: List<String>? = null,
    ): Session = lists.createSession(projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, toolGroups, extensionsOff)

    /** [createSession] for a team member's conversation (docs/TEAM.md): the server checks its scope and session mode. */
    @Throws(Exception::class)
    suspend fun createMemberSession(
        agentMemberId: String,
        projectId: String,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
        extensionsOff: List<String>?,
    ): Session = lists.createSession(projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, toolGroups, extensionsOff, agentMemberId)

    /** Creates an empty conversation for a team member so voice-only mode can bind immediately. */
    @Throws(Exception::class)
    suspend fun createIdleMemberSession(
        projectId: String,
        agentMemberId: String,
        backendId: NativeBackendId? = null,
        backendProfileId: String? = null,
        model: String? = null,
        mode: String? = null,
        approval: String? = null,
        agentId: String? = null,
    ): Session = lists.createIdleMemberSession(projectId, agentMemberId, backendId, backendProfileId, model, mode, approval, agentId)

    /** Creates an empty conversation on the named peer with the member's own defaults. */
    @Throws(Exception::class)
    suspend fun createLinkedMemberSession(serverId: String, memberId: String, projectId: String, clientSessionId: String): Session =
        lists.createLinkedMemberSession(serverId, memberId, projectId, clientSessionId)

    /** Folds a member the server answered with into the list; an archived one leaves it. */
    fun applyTeamMember(member: AgentMember) = lists.applyTeamMember(member)

    /** The whole team as the lists stream sends it on any change, made on this device or another. */
    fun replaceTeamMembers(members: List<AgentMember>) = lists.replaceTeamMembers(members)

    /** Drops a deleted member from the list. */
    fun removeTeamMember(id: String) = lists.removeTeamMember(id)

    /** Binds a provider conversation found on the server's machine; an already bound one comes back with `created` false. */
    @Throws(Exception::class)
    suspend fun importExternalSession(backendId: String, backendProfileId: String, nativeSessionId: String): ExternalSessionImport =
        lists.importExternalSession(backendId, backendProfileId, nativeSessionId)

    /** Takes a terminal hold back and folds the released session in; 409 `TERMINAL_STILL_RUNNING` unless [force]. */
    @Throws(Exception::class)
    suspend fun releaseTerminalHold(id: String, force: Boolean = false): Session = lists.releaseTerminalHold(id, force)

    @Throws(Exception::class)
    suspend fun promoteProject(id: String, name: String): Project = lists.promoteProject(id, name)

    @Throws(Exception::class)
    suspend fun setProjectPinned(id: String, pinned: Boolean): Project = lists.setProjectPinned(id, pinned)

    /** Freeze and persist the exact first message and configuration before the request can leave. */
    @Throws(Exception::class)
    fun prepareCreation(
        projectId: String?,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference> = emptyList(),
        agentId: String? = null,
    ): PendingSessionCreation = prepareCreation(projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, null)

    /** [prepareCreation] that also freezes the `device:<id>` tool groups the CLI starts with. */
    @Throws(Exception::class)
    fun prepareCreation(
        projectId: String?,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
    ): PendingSessionCreation = prepareCreation(projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, toolGroups, null)

    /** [prepareCreation] that also freezes the `mcp:<name>` / `skill:<name>` entries the CLI starts without. */
    @Throws(Exception::class)
    fun prepareCreation(
        projectId: String?,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
        extensionsOff: List<String>?,
    ): PendingSessionCreation = prepareMemberCreation(null, projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, toolGroups, extensionsOff)

    /** [prepareCreation] for a team member's conversation when [agentMemberId] is set (docs/TEAM.md). */
    @Throws(Exception::class)
    fun prepareMemberCreation(
        agentMemberId: String?,
        projectId: String?,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
        extensionsOff: List<String>?,
    ): PendingSessionCreation = creations.persist(
        creationInput(agentMemberId, projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, toolGroups, extensionsOff),
        targetServerId = projectId?.let(api::serverOf),
    )

    /** The Android draft owns no second copy of the request. Freeze all fields before the first suspension. */
    @Throws(Exception::class)
    suspend fun prepareDraftCreation(
        draftId: String,
        serverId: String,
        agentMemberId: String?,
        projectId: String?,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
        extensionsOff: List<String>?,
    ): PendingSessionCreation {
        val current = if (projectId != null) lists.captureTarget(projectId) else lists.captureServer(serverId.ifEmpty { null })
        check(current() && (projectId == null || api.serverOf(projectId).orEmpty() == serverId)) { L10n.uiText("composer.error.sessionMissing") }
        val body = creationInput(agentMemberId, projectId, prompt, attachments, backendId, backendProfileId, model, mode, approval, context, agentId, toolGroups, extensionsOff)
        val request = withContext(outboxIO) { creations.persist(body, serverId, draftId) }
        if (!current()) throw CancellationException("Server selection changed")
        return request
    }

    /** A received or explicitly rejected Android creation can retire only its own journal entry. */
    @Throws(Exception::class)
    suspend fun finishDraftCreation(request: PendingSessionCreation) = withContext(outboxIO) {
        creations.requirePending(request)
        creations.remove(request.id)
    }

    private fun creationInput(
        agentMemberId: String?,
        projectId: String?,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference>,
        agentId: String?,
        toolGroups: List<String>?,
        extensionsOff: List<String>?,
    ): NativeSessionCreateInput {
        require(projectId == null || projectId.isNotBlank()) { "请选择项目" }
        require(projectId != null || backendId != NativeBackendId.CHAT) { "快速对话需要专属项目" }
        require(projectId != null || context.fileReferences().isNullOrEmpty()) { "无项目任务不能引用其他项目文件" }
        require(prompt.isNotBlank()) { "请输入任务内容" }
        return NativeSessionCreateInput(
            clientSessionId = newClientId(), projectId = projectId, projectless = if (projectId == null) true else null,
            backendId = backendId?.takeIf { agentId == null } ?: agentId?.let(AgentIds::builtin), agentId = agentId?.takeIf { AgentIds.builtin(it) == null },
            backendProfileId = backendProfileId, model = model?.takeIf { it.isNotBlank() },
            mode = mode?.takeIf { it.isNotBlank() }, approval = approval?.takeIf { it.isNotBlank() },
            toolGroups = toolGroups?.toList(), extensionsOff = extensionsOff?.toList(), agentMemberId = agentMemberId,
            initialMessage = NativeMessageInput(commandId = newClientId(), text = prompt,
                attachments = attachments.takeIf { it.isNotEmpty() }?.map { AttachmentRef(it.id) },
                context = context.fileReferences(),
                references = context.sessionReferences()),
        )
    }

    @Throws(Exception::class)
    fun pendingCreation(id: String): PendingSessionCreation? = creations.find(id)

    @Throws(Exception::class)
    fun pendingCreations(): List<PendingSessionCreation> = creations.list()

    /**
     * A server receipt updates the list but retains the request until the UI has durably cleared
     * the submitted draft. A crash between those steps must still retry the same task identity.
     */
    @Throws(Exception::class)
    suspend fun createPreparedSession(request: PendingSessionCreation): Session {
        val projectId = request.body.projectId
        val current = projectId?.let(lists::captureTarget)
        withContext(outboxIO) { creations.requirePending(request) }
        if (current?.invoke() == false || (projectId != null && api.serverOf(projectId) != request.targetServerId)) {
            throw CancellationException("Server selection changed")
        }
        return lists.createPreparedSession(request.body, request.targetServerId)
    }

    /** Call only after the UI has durably cleared its submitted draft and pending pointer. */
    @Throws(Exception::class)
    fun acknowledgePreparedCreation(id: String) = creations.remove(id)

    /** Stop tracking after an explicit user decision; this does not cancel any server-side task. */
    @Throws(Exception::class)
    fun discardPreparedCreation(id: String) = creations.remove(id)

    /* --------------------------------------------------------------------------------------- */
    /* Stream: select, dial, frames                                                             */
    /* --------------------------------------------------------------------------------------- */

    /** Opens a session and subscribes to its native stream, replacing any previous subscription. */
    fun select(session: Session) {
        if (openSessionId == session.id && sync.streaming(session.id)) {
            core.update { it.copy(selected = session, context = measuredContext(session, it.sessionId, it.context)) }
            // A new visit starts at the head even if an older page from the last visit is still in flight.
            sync.jumpToLatest()
            return
        }
        pendingDiscussion = null
        log("select ${session.id} state=${session.state}")
        sync.open(session.id, session)
    }

    /**
     * The reader's retry on a [ConnectionView]: the server is asked at every address now, and the
     * open stream and the list are read again.
     */
    fun retryConnection() {
        reachability.retryNow()
        if (openSessionId != null) retry()
        refresh()
    }

    /** Re-opens the current session's stream, e.g. after [RiffetConnectionState.Failed]. */
    fun retry() {
        log("retry ${openSessionId}")
        core.update { it.copy(historyRetries = 0) }
        openSessionId?.let { sync.open(it, null) }
    }

    /**
     * The app is back in front. A stream that is still live is left alone; one that died while the
     * phone slept is redialled now instead of waiting out the transport's backoff.
     */
    fun wake() = wake(networkChanged = false)

    /**
     * On a network switch the previous interface's socket can stay half-open until the silence
     * watchdog fires, so a live stream is redialled immediately when [networkChanged] is true.
     */
    fun wake(networkChanged: Boolean) {
        log("wake connection=${core.value.connection} networkChanged=$networkChanged paused=$paused")
        if (_unauthenticated.value) return
        val redial = paused || networkChanged
        paused = false
        val state = core.value.connection
        if (state != RiffetConnectionState.Idle) {
            if (redial || state is RiffetConnectionState.Failed) retry()
            sync.wake(redial)
        }
        // Back in front after a while, or currently showing a load error: catch up the lists too.
        if (lists.list.value.error != null || platformNowMillis() - lists.refreshedAt > REFRESH_ON_WAKE_MILLIS) refresh()
    }

    fun listsChanged(data: String?) = lists.listsChanged(data)

    /** Suspend foreground streaming without discarding the visible transcript or its anchor. */
    fun pause() {
        flush()
        paused = true
        // Stopped on purpose, not lost: what is on screen is the last thing received, and coming back
        // reads as catching up ([ConnectionView.Syncing]), never as a failure.
        core.update { state ->
            state.withoutLiveStatus().copy(
                dial = state.dial + 1,
                connection = if (state.sessionId != null && !_unauthenticated.value) RiffetConnectionState.Connecting else state.connection,
            )
        }
        sync.pause()
        lists.cancelPrefetch()
    }

    /**
     * Back from the background where the server pushed every alert itself: the next list read is a
     * fresh baseline, so transitions from while away are not announced a second time.
     */
    fun forgetSessionStates() = lists.forgetStates()

    /** Writes the open transcript to the device now, e.g. as the app leaves the foreground. */
    fun flush() = sync.flush()

    /**
     * Freeze a final cache write before clear cancels store jobs. The host runs this captured
     * work in a short independent scope and closes the old cache only after it completes.
     */
    fun captureFinalFlush(): suspend () -> Unit {
        val writeList = lists.captureFinalFlush()
        val writeLanes = sync.captureFinalFlush()
        return { writeList(); writeLanes() }
    }

    /** Cancels the stream and drops every per-session value. The store returns to [Idle]. */
    fun clear() {
        pendingDiscussion = null
        log("clear")
        lists.clear()
        sync.clear()
        _liveMetrics.value = emptyMap()
        // A new epoch and dial, and nothing else carried over: not the transcript, the deliveries
        // (a created session's receipt included, which is store-level and only cleared here), the composer's state or the connection.
        core.update { StoreState(epoch = it.epoch + 1, dial = it.dial + 1) }
    }

    /** The server rejected this device's token; see [unauthenticated]. */
    private fun signedOut() {
        if (_unauthenticated.value) return
        log("unauthenticated: device token rejected")
        _unauthenticated.value = true
        core.update { state ->
            state.withoutLiveStatus().copy(
                dial = state.dial + 1,
                connection = if (state.sessionId != null) RiffetConnectionState.Failed(UNAUTHENTICATED_REASON) else state.connection,
            )
        }
        sync.signedOut()
        lists.cancelPrefetch()
    }

    /* --------------------------------------------------------------------------------------- */
    /* History: older pages and gap repair                                                      */
    /* --------------------------------------------------------------------------------------- */

    /**
     * The web's `loadOlder`: fetches the page before the oldest event on screen and prepends it.
     *
     * Safe to call on every scroll frame: a no-op while a page is loading (a backing-off retry
     * counts), after the exposed failure until [retryHistory], and once the transcript's start is
     * reached. A failed page is retried here with a growing wait; only [HISTORY_PAGE_ATTEMPTS]
     * failures in a row set [StoreState.historyError], so a flaky moment never reaches the reader.
     */
    fun loadOlder() {
        sync.loadOlder()
    }

    fun retryHistory() {
        core.update { it.copy(historyError = null) }
        if (core.value.connection is RiffetConnectionState.Failed) retry() else loadOlder()
    }

    fun retryNewerHistory() {
        core.update { it.copy(newerHistoryError = null) }
        if (core.value.connection is RiffetConnectionState.Failed) retry() else loadNewer()
    }

    /**
     * Fetches the page before the oldest event of [toolCallId]'s transcript and prepends it.
     *
     * The web's `SubagentSession.loadEarlier` (`SubagentSession.tsx` ~115), including the parent's
     * guards: a no-op without a cursor, while a page is loading, after a failure, or once the child's
     * own start is reached. The child's history cursor rides the parent's route as `toolCallId`; the
     * page's `history` is stored on the *child* transcript, so the parent's paging is untouched.
     */
    fun loadOlderSubagent(toolCallId: String) = sync.loadOlderLane(toolCallId)

    /** Fetches the page after the newest held event of [toolCallId]'s lane while away from its tail. */
    fun loadNewerSubagent(toolCallId: String) = sync.loadNewerLane(toolCallId)

    /** Returns [toolCallId]'s lane to its newest rows after bottom eviction. */
    fun jumpToLatestSubagent(toolCallId: String) = sync.jumpToLatestLane(toolCallId)

    /** Reports which end of [toolCallId]'s window the reader is nearer to, guiding eviction. */
    fun setSubagentReaderAtEnd(toolCallId: String, atEnd: Boolean) = sync.setLaneReaderAtEnd(toolCallId, atEnd)

    /** Clears the child paging failure so the reader may retry the top or bottom of the page. */
    fun clearSubagentError() = sync.clearLaneError(null)

    /** Clears paging errors on [toolCallId]'s child lane specifically. */
    fun clearSubagentError(toolCallId: String) = sync.clearLaneError(toolCallId)

    /* --------------------------------------------------------------------------------------- */
    /* Composer: upload, send, queue, retry, answer                                             */
    /* --------------------------------------------------------------------------------------- */

    /**
     * Uploads one already-prepared attachment and returns the server's record.
     *
     * `picked.bytes` has already been downscaled by the platform picker (see
     * `rememberAttachmentPicker`), which is what keeps the base64 body far below the server's
     * 24 MiB inline attachment cap; the composer additionally rejects anything that still exceeds it.
     */
    @Throws(Exception::class)
    suspend fun uploadAttachment(picked: UploadableAttachment): Attachment = composer.uploadAttachment(picked)

    /** The caller captures the destination before picking a file, including on the new session page. */
    @Throws(Exception::class)
    suspend fun uploadFile(file: UploadableFile, projectId: String?, progress: UploadProgress): Attachment =
        api.uploadFile(file, projectId, progress)

    /** The `/` menu for [session]'s backend, in the project and profile it runs on. */
    @Throws(Exception::class)
    suspend fun slashCatalog(session: Session): NativeSlashCatalog =
        api.agentSlashCatalog(session.agent ?: AgentIds.wire(NativeBackendId.CURSOR), sessionId = session.id)

    /** Project-scoped upload, for the home composer that has no session yet. */
    @Throws(Exception::class)
    suspend fun uploadAttachment(picked: UploadableAttachment, projectId: String?): Attachment =
        composer.uploadAttachment(picked, projectId)

    /**
     * Sends a message, applying the running-task preference when a safe live target is available.
     *
     * Capability discovery may suspend before choosing the endpoint. The exact selected request
     * is persisted in the outbox before its POST, so a crash after writing to the socket leaves it
     * available for an identical retry.
     *
     * @return true only when the server returned a receipt, i.e. when the composer may clear the
     *   draft. An unknown result keeps the draft-clearing decision to the user via the uncertain row.
     */
    @Throws(Exception::class)
    suspend fun send(
        text: String,
        attachments: List<Attachment> = emptyList(),
        context: List<PromptContextReference> = emptyList(),
        interrupt: Boolean = false,
        onStored: (() -> Unit)? = null,
    ): Boolean = composer.send(text, attachments, context, interrupt, onStored)

    /** [send] or [enqueue] with the Agents and team members the message `@`-mentions; an empty list mentions none. */
    @Throws(Exception::class)
    suspend fun sendMentioning(
        text: String,
        attachments: List<Attachment>,
        context: List<PromptContextReference>,
        agents: List<AgentMention>,
        interrupt: Boolean = false,
        enqueue: Boolean = false,
        onStored: (() -> Unit)? = null,
    ): Boolean = composer.sendMentioning(text, attachments, context, agents, interrupt, enqueue, onStored)

    /** The selected intent remains visible even when the task temporarily cannot accept it. */
    fun prefersSteerWhileRunning(): Boolean =
        list.value.settings?.composerRunningBehavior == "steer" && core.value.isWorking()

    @Throws(Exception::class)
    suspend fun enqueue(text: String, attachments: List<Attachment>, context: List<PromptContextReference>, onStored: (() -> Unit)? = null): Boolean =
        composer.enqueue(text, attachments, context, onStored)

    // Keep a single unconfirmed question so a retry of the same draft reuses both request IDs.
    private var pendingDiscussion: Pair<Int, DiscussionCreateInput>? = null

    @Throws(Exception::class)
    suspend fun askAboutLatest(sessionId: String, question: String): Session {
        val opened = core.value
        if (opened.sessionId != sessionId || opened.selected?.origin?.kind == "discussion" || question.isBlank()) {
            error(L10n.errorText("COMMAND_UNAVAILABLE").orEmpty())
        }
        val current = lists.captureTarget(sessionId)
        val owner = api.serverOf(sessionId)
        val pending = pendingDiscussion?.takeIf { it.first == opened.epoch && it.second.text == question }
        val request = pending?.second ?: run {
            val answer = opened.timeline.lastOrNull { it is TimelineItem.Assistant && it.text.any(Char::isLetterOrDigit) }
                as? TimelineItem.Assistant
            if (answer == null || opened.hasNewerHistory) error(L10n.errorText("DISCUSSION_SOURCE_UNAVAILABLE").orEmpty())
            val event = answer.event
            val exact = answer.text.trim().take(240).dropLastWhile { it.isHighSurrogate() }
            DiscussionCreateInput(
                anchor = riffet.contracts.MarkAnchor(
                    messageId = event.nativeId ?: event.sequence.toString(), aliases = event.nativeAliases,
                    runId = event.runId, nativeTurnId = event.nativeTurnId, sequence = event.sequence,
                ),
                quote = riffet.contracts.MarkQuote(exact, "", ""),
                clientSessionId = newClientId(), commandId = newClientId(), text = question,
            ).also { pendingDiscussion = opened.epoch to it }
        }
        val result = api.forServer(owner).createDiscussion(sessionId, request).session
        if (pendingDiscussion?.second === request) pendingDiscussion = null
        if (!current() || core.value.epoch != opened.epoch) throw CancellationException("Conversation changed")
        lists.applySession(result, owner, localChange = true)
        return result
    }

    /** Recheck command ownership before a toolbar action can invoke a project skill. */
    @Throws(Exception::class)
    suspend fun enqueueCompaction(session: Session, command: String): Boolean {
        val opened = core.value
        if (opened.sessionId != session.id) return false
        val catalog = try {
            slashCatalog(session)
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Throwable) {
            null
        }
        val current = core.value
        if (current.epoch != opened.epoch || current.selected?.backendProfileId != session.backendProfileId ||
            current.selected?.agent != session.agent || current.selected?.configRevision != session.configRevision) return false
        val item = catalog?.items?.firstOrNull { it.name.equals(command.removePrefix("/"), true) }
        // A partial catalog can still explicitly identify the provider's compression command.
        val confirmed = item?.kind == "command" && item.result == "conversation"
        if (catalog == null || (catalog.reason != null && !confirmed) || item?.isSkill == true || item?.path != null) {
            core.updateSend(opened.epoch) { it.copy(error = L10n.errorText("COMMAND_UNAVAILABLE")) }
            return false
        }
        return enqueue(command, emptyList(), emptyList())
    }

    private fun writableSteerTarget(): riffet.contracts.NativeTurnTarget? {
        val state = core.value
        val session = state.selected ?: return null
        val current = state.status ?: return null
        val target = current.activeTurn?.target() ?: return null
        val providerConnection = current.connection
        if (session.archivedAt != null || target.nativeSessionId.isBlank() || target.turnId.isBlank() ||
            state.sessionId != session.id || state.connection !is RiffetConnectionState.Live ||
            (providerConnection != null && providerConnection.state != "connected") || current.phase != NativeStatusPhase.BUSY || current.interaction != null || state.interaction != null ||
            target.nativeSessionId != session.nativeSessionId || state.uncertain.isNotEmpty()) return null
        return target
    }

    private suspend fun defaultSteerTarget(): riffet.contracts.NativeTurnTarget? {
        if (list.value.settings?.composerRunningBehavior != "steer") return null
        // With no current task this remains a normal send. A busy task never silently becomes queue.
        if (!core.value.isWorking()) return null
        val sessionId = core.value.selected?.id ?: return null
        val target = writableSteerTarget() ?: error(L10n.uiText("composer.error.steerUnavailable"))
        val supported = api.sessionCatalog(sessionId).capabilities.supportsSteer
        if (!supported || core.value.selected?.id != sessionId || writableSteerTarget() != target) {
            error(L10n.uiText("composer.error.steerUnavailable"))
        }
        return target
    }

    /** Binds this submission to the target the caller observed; never replaces it with a newer turn. */
    @Throws(Exception::class)
    suspend fun steer(
        text: String,
        attachments: List<Attachment>,
        context: List<PromptContextReference>,
        target: riffet.contracts.NativeTurnTarget,
    ): Boolean = composer.steer(text, attachments, context, target)

    @Throws(Exception::class)
    suspend fun steerQueued(run: Run, target: riffet.contracts.NativeTurnTarget): Boolean {
        val state = core.value
        val current = state.status
        if (state.connection !is RiffetConnectionState.Live || current?.phase != riffet.contracts.NativeStatusPhase.BUSY || current.interaction != null ||
            current.activeTurn?.target() != target || state.uncertain.isNotEmpty()) return false
        return composer.steerQueued(run, target)
    }

    /**
     * Actions the control snapshot allows for a queued run. Null when no snapshot has arrived, so the
     * caller keeps its previous rule; empty when the run is not a queued inbox entry.
     */
    fun actionsForQueued(runId: String, commandId: String): List<String>? = core.value.actionsForQueued(runId, commandId)

    /** Interrupts the running turn and promotes an already accepted queued run, keeping its keys. */
    @Throws(Exception::class)
    suspend fun sendQueuedNow(run: Run): Boolean = composer.sendQueuedNow(run)

    /** Stops the CLI's current turn, as the web's stop button does. */
    @Throws(Exception::class)
    suspend fun interrupt(sessionId: String) {
        // Every active-conversation failure is reported through the composer state.
        composer.interrupt(sessionId)
    }

    @Throws(Exception::class)
    suspend fun interruptFor(sessionId: String): Boolean = composer.interruptFor(sessionId)

    /** Activities with a stop request out; their rows read "停止中" until the server reports otherwise. */
    val stoppingActivities: StateFlow<Set<String>> = Projection(core.state) { it.stoppingActivities }

    /**
     * Asks the server to stop a background task. The row turns to "停止中" at once; the server's later
     * state (`stopped`, or still `running` if the CLI refused) is what it finally shows. False when the
     * request failed, in which case the optimistic mark is taken back.
     */
    @Throws(Exception::class)
    suspend fun stopActivity(activityId: String): Boolean {
        val opened = core.value
        val sessionId = opened.sessionId ?: return false
        val epoch = opened.epoch
        if (activityId in opened.stoppingActivities) return true
        core.reduce(epoch) { it.copy(stoppingActivities = it.stoppingActivities + activityId) }
        return try {
            api.stopNativeActivity(sessionId, activityId)
            // The server's state is the answer; a CLI that refused leaves the task running, and the mark must not outlive that.
            scope.launch {
                delay(STOP_ACTIVITY_GRACE_MS)
                core.reduce(epoch) { it.copy(stoppingActivities = it.stoppingActivities - activityId) }
            }
            true
        } catch (cancellation: CancellationException) {
            core.reduce(epoch) { it.copy(stoppingActivities = it.stoppingActivities - activityId) }
            throw cancellation
        } catch (error: Throwable) {
            log("stop activity failed ${error::class.simpleName}: ${error.message}")
            core.reduce(epoch) { it.copy(stoppingActivities = it.stoppingActivities - activityId) }
            false
        }
    }

    /** The full text of an activity's preview, or null when it cannot be read. */
    @Throws(Exception::class)
    suspend fun sessionReferencePages(sessionId: String, snapshotRef: String): List<String> =
        withContext(Dispatchers.Default) { riffet.shared.sessionReferencePages(api.sessionBlob(sessionId, snapshotRef)) }

    @Throws(Exception::class)
    suspend fun activityText(blobRef: String): String? {
        val sessionId = core.value.sessionId ?: return null
        return try {
            api.sessionBlob(sessionId, blobRef)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Throwable) {
            log("activity blob failed ${error::class.simpleName}: ${error.message}")
            null
        }
    }

    /** Cancels a run: removing a queued message, or stopping the one in flight. */
    @Throws(Exception::class)
    suspend fun cancelRun(run: Run): Boolean = composer.cancelRun(run)

    /**
     * The queue's "编辑": takes a queued message out of the queue and hands back its text and
     * attachments for the input. Null when the cancel failed, so the draft is never duplicated.
     */
    @Throws(Exception::class)
    suspend fun takeBackQueued(run: Run): QueuedDraft? = composer.takeBackQueued(run)

    /** Android persists the merged draft before a locally rejected command is retired. */
    @Throws(Exception::class)
    suspend fun restoreQueued(run: Run, save: suspend (QueuedDraft) -> Unit): Boolean =
        composer.takeBackQueued(run, save) != null

    /**
     * Retries an uncertain send with the *original* request. The body comes from the outbox, so the
     * `commandId` — and therefore the server's idempotency receipt — is unchanged. When the original
     * request cannot be found the retry is refused instead of being invented.
     */
    @Throws(Exception::class)
    suspend fun retryRun(run: Run): Boolean = composer.retryRun(run)

    @Throws(Exception::class)
    suspend fun checkRun(run: Run): riffet.shared.NativeRunRecovery? = composer.checkRun(run)

    @Throws(Exception::class)
    suspend fun continueRun(run: Run, queuedRunIds: List<String>): Boolean = composer.continueRun(run, queuedRunIds)

    /** Re-reads the run list, so the UI can reconcile an unknown result against the server. */
    @Throws(Exception::class)
    suspend fun refreshRuns() = composer.refreshRuns()

    /** Submits an answer to the CLI dialog and updates [interaction] from the result. */
    @Throws(Exception::class)
    suspend fun respondInteraction(response: NativeInteractionResponse): NativeInteractionResult =
        interactions.respondInteraction(response)

    /** Asks the server what the CLI is showing right now; used by the card's "同步". */
    @Throws(Exception::class)
    suspend fun syncInteraction(): NativeInteraction? = interactions.syncInteraction()

    /** Extends the pending protocol interaction's deadline and applies the authoritative revision. */
    @Throws(Exception::class)
    suspend fun extendInteraction(interactionId: String): NativeInteraction = interactions.extendInteraction(interactionId)

    /** Clears the composer's error/notice lines, e.g. when the user starts a new attempt. */
    fun clearComposerMessages() = composer.clearComposerMessages()
}

/** Older Droid meters cached a character estimate as measured occupancy; keep the transcript. */
internal fun measuredContext(selected: Session?, openSessionId: String?, value: NativeContext?): NativeContext? = value?.takeUnless {
    selected?.takeIf { session -> session.id == openSessionId }?.backendId == NativeBackendId.DROID &&
        it.limitKind != "compaction"
}

/** What moves when a conversation gets a new message; metadata edits leave it alone. */
internal fun Session.activityStamp(): String = lastActivityAt ?: updatedAt

/** How long a requested stop shows as pending before the server's own state for the activity is all that counts. */
private const val STOP_ACTIVITY_GRACE_MS = 20_000L

/** How long the transcript or the lists must be quiet before they are written to the device. */
internal const val SAVE_DELAY_MILLIS = 1_000L

internal fun log(message: String) = AppLog.log("store", message)

internal fun shortId(id: String?): String = id?.takeLast(8) ?: "-"

internal fun describeRun(run: Run): String {
    val standing = run.standing()
    return "${shortId(run.id)}:${standing?.status ?: run.state}/${standing?.input}"
}

/** How long the device copy must sit still before the search index catches up with it. */
private const val INDEX_DELAY_MILLIS = 3_000L

/** Returning to the app after this long refreshes the lists, and so the prefetch. */
private const val REFRESH_ON_WAKE_MILLIS = 30_000L

/** What the connection and the list say once the server has rejected this device's token. */
internal val UNAUTHENTICATED_REASON: String get() = L10n.uiText("auth.unauthenticated")

/** Every subagent lane of [sessionId] (`sub:<toolCallId>`), as the trace summary lists them. */
data class SubagentLanes(val sessionId: String, val lanes: List<SessionLane>)
