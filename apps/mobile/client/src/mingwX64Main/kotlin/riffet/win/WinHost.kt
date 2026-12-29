package riffet.win

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.cache.ListCache
import riffet.cache.TimelineCache
import riffet.cache.createLocalFiles
import riffet.cache.createTranscriptIndex
import riffet.contracts.AgentIds
import riffet.contracts.FILE_BUDGET_PREVIEW_EMBEDDED_IMAGE_BYTES
import riffet.contracts.SessionState
import riffet.contracts.LIST_POLL_MS_BACKGROUND
import riffet.contracts.PluginCapabilities
import riffet.contracts.RiffetJson
import riffet.contracts.TERMINAL_KEPT_ROWS_MAC
import riffet.contracts.TerminalAppearance
import riffet.contracts.TerminalClipboardWrite
import riffet.contracts.WORKSPACE_PANE_BUDGET_MAX_PANES
import riffet.core.ReasoningChannel
import riffet.core.TimelineItem
import riffet.core.splitToolPath
import riffet.i18n.L10n
import riffet.shared.AppLog
import riffet.shared.DeviceTokenStore
import riffet.shared.IssuedDevice
import riffet.shared.RiffetApi
import riffet.shared.RiffetClientConfig
import riffet.shared.RiffetConnection
import riffet.shared.TerminalConnection
import riffet.shared.isAssistant
import riffet.shared.isQuickChat
import riffet.shared.serverOrigin
import riffet.ui.composer.TodoEntry
import riffet.ui.composer.TodoStatus
import riffet.ui.composer.todoEntries
import riffet.ui.plugins.PluginHub
import riffet.ui.state.InboxStore
import riffet.ui.state.ListPolling
import riffet.ui.state.ListsFeed
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.SessionMarks
import riffet.ui.state.SessionStore
import riffet.ui.state.active
import riffet.ui.state.sessionAlerts
import riffet.ui.timeline.ToolBlock
import riffet.ui.timeline.activityView
import riffet.ui.timeline.toolPresentation
import riffet.ui.timeline.TimelinePresenter
import riffet.ui.timeline.TimelineRow

/** Synchronous credential store backed by Windows Credential Manager in the C# host. */
interface WinSecretStore {
    fun read(account: String): String?
    fun write(account: String, value: String?)
}

/** Per-server device token adapter over [WinSecretStore], identical in semantics to macOS `ServerTokenStore`. */
class WinServerTokenStore(
    private val secrets: WinSecretStore,
    private val baseUrl: String,
) : DeviceTokenStore {
    private val account = winTokenAccount(baseUrl)

    override suspend fun loadPairings(): String? = secrets.read("$account:pairings")

    override suspend fun savePairings(value: String) = secrets.write("$account:pairings", value)

    override suspend fun load(): String? = secrets.read(account)

    override suspend fun loadOrigin(): String? = if (load().isNullOrEmpty()) null else serverOrigin(baseUrl)

    override suspend fun save(token: String, origin: String) = replace(token)

    override suspend fun clear() = replace(null)

    // A serialized pairing takes precedence over the raw token, including after re-pairing.
    internal fun replace(token: String?) {
        secrets.write(account, token)
        secrets.write("$account:pairings", null)
    }

    override suspend fun loadServer(): String = baseUrl

    override suspend fun saveServer(baseUrl: String) = Unit
}

fun winTokenAccount(baseUrl: String): String = "device-token:" + baseUrl.trimEnd('/').lowercase()

/**
 * Process-scoped Windows client host (`apps/windows/Riffet`), counterpart to `MacHost`.
 *
 * Uses a single-threaded serialized dispatcher on `Dispatchers.Default` because Kotlin/Native
 * `mingwX64` does not ship a platform `Dispatchers.Main`. All UI marshaling happens in C# via
 * `DispatcherQueue.TryEnqueue`.
 */
class WinHost(
    private val secrets: WinSecretStore,
    private val onEvent: (eventType: String, payloadJson: String) -> Unit,
    onBrowserPacket: (Long, ByteArray, Boolean) -> Unit,
    private val onTerminalOutput: (terminalId: String, bytes: ByteArray, fresh: Boolean, cols: Int, rows: Int) -> Unit,
) {
    private val failures = CoroutineExceptionHandler { _, error ->
        AppLog.log("win-host", "background failure ${error::class.simpleName}: ${error.message}")
        emitError("BACKGROUND_FAILURE", error.message ?: error::class.simpleName.orEmpty())
    }
    private val hostDispatcher = Dispatchers.Default.limitedParallelism(1)
    internal val scope: CoroutineScope = CoroutineScope(SupervisorJob() + hostDispatcher + failures)
    internal val device = WinDevice(scope)
    internal val browser = WinBrowser(onBrowserPacket)

    private val _store = MutableStateFlow<SessionStore?>(null)
    val store: StateFlow<SessionStore?> = _store.asStateFlow()

    private val _inbox = MutableStateFlow<InboxStore?>(null)
    val inbox: StateFlow<InboxStore?> = _inbox.asStateFlow()

    private var storeScope: CoroutineScope? = null
    private var cacheFinalizer: Job? = null
    private var timelines: TimelineCache? = null
    private var poll: Job? = null
    private var feed: Job? = null
    private var listsFeed: ListsFeed? = null
    private val pokes = Channel<Unit>(Channel.CONFLATED)
    private val terminals = LinkedHashMap<String, TerminalConnection>()
    private class ConversationWindow(val key: String, val store: SessionStore, val scope: CoroutineScope) {
        fun shutdown(): suspend () -> Unit {
            val write = store.captureFinalFlush()
            store.clear()
            scope.cancel()
            return write
        }
    }
    private val windows = MutableStateFlow<Map<String, ConversationWindow>>(emptyMap())

    var connection: RiffetConnection? = null
        private set

    var presenter: TimelinePresenter? = null
        private set

    var marks: SessionMarks? = null
        private set

    var plugins: PluginHub? = null
        private set

    var detached: Boolean = false
        private set

    val api: RiffetApi? get() = if (detached) null else connection?.apiOrNull()

    var terminalAppearance: TerminalAppearance? = null
        set(value) {
            field = value
            api?.terminalAppearance = value
        }

    var foreground: Boolean = true
        set(value) {
            if (field == value) return
            field = value
            if (detached) return
            if (value) {
                _store.value?.wake()
                scope.launch {
                    windows.value.values.forEach { window ->
                        val state = window.store.connection.value
                        if (state is RiffetConnectionState.Reconnecting || state is RiffetConnectionState.Failed)
                            window.store.retry()
                    }
                }
                poke()
            } else {
                flushAll()
            }
        }

    fun flushAll() {
        if (detached) return
        _store.value?.flush()
        windows.value.values.forEach { it.store.flush() }
    }

    fun hasToken(baseUrl: String): Boolean = !secrets.read(winTokenAccount(baseUrl)).isNullOrEmpty()

    fun saveToken(baseUrl: String, token: String) = WinServerTokenStore(secrets, baseUrl).replace(token)

    fun forgetToken(baseUrl: String) = WinServerTokenStore(secrets, baseUrl).replace(null)

    suspend fun pair(baseUrl: String, code: String, deviceName: String): IssuedDevice {
        val url = baseUrl.trimEnd('/')
        val pairing = RiffetConnection(WinServerTokenStore(secrets, url))
        try {
            // The UI saves only after confirming this is still the active pairing request.
            return pairing.probe(url).pairDevice(code, deviceName)
        } finally {
            pairing.close()
        }
    }

    suspend fun requestPairingCode(): String? = api?.pairingCode()?.code

    fun installDetached(): SessionStore {
        uninstall()
        val url = "http://localhost:9"
        val next = RiffetConnection(WinServerTokenStore(secrets, url))
        connection = next
        val api = next.connect(url)
        val child = CoroutineScope(SupervisorJob() + hostDispatcher + failures)
        storeScope = child
        val created = SessionStore(api = api, scope = child)
        presenter = TimelinePresenter(created, child, withOutputs = true)
        detached = true
        _store.value = created
        attachStateObservers(created, null, child)
        emitConnectionState("detached", url)
        return created
    }

    fun install(baseUrl: String): SessionStore {
        uninstall()
        val url = baseUrl.trimEnd('/')
        val winCapabilities = PluginCapabilities.MACOS.map { if (it == "client.macos") "client.windows" else it }
        val next = RiffetConnection(
            WinServerTokenStore(secrets, url),
            config = RiffetClientConfig(
                features = listOf(
                    "quick-chat",
                    "pi-agent",
                    "antigravity-agent",
                    "projectless-tasks",
                    riffet.contracts.SERVER_LINKS_FEATURE,
                    riffet.contracts.LINKED_TEAM_FEATURE,
                    AgentIds.PLUGIN_AGENTS_FEATURE,
                ),
                pluginCapabilities = winCapabilities,
            ),
        )
        connection = next
        val api = next.connect(url)
        api.terminalAppearance = terminalAppearance
        val child = CoroutineScope(SupervisorJob() + hostDispatcher + failures)
        storeScope = child
        val lists = ListCache(createLocalFiles(), api.baseUrl, previousWrites = cacheFinalizer)
        val lanes = TimelineCache(
            createLocalFiles(),
            api.baseUrl,
            index = createTranscriptIndex(api.baseUrl),
            previousWrites = cacheFinalizer,
        )
        timelines = lanes
        val created = SessionStore(
            api = api,
            scope = child,
            listCache = lists,
            timelineCache = lanes,
            onPeerUnlinked = { id ->
                windows.value.forEach { (sessionId, window) ->
                    window.store.closeUnlinkedSession(id)
                    if (window.store.openSession.value.sessionId == null) releaseWindow(sessionId, window.key, removed = true)
                }
            },
        )
        presenter = TimelinePresenter(created, child, withOutputs = true)
        val savedMarks = SessionMarks(api, child)
        marks = savedMarks
        val hub = PluginHub(api, child)
        plugins = hub
        val inboxStore = InboxStore(api, child)
        _inbox.value = inboxStore
        inboxStore.ensureLoaded()
        _store.value = created
        AppLog.log("win-host", "store installed for $url")
        device.install(api) { connection === next && !created.unauthenticated.value }
        attachStateObservers(created, inboxStore, child)
        child.launch {
            created.removedSessions.collect { ids ->
                if (_store.value === created) ids.forEach { id ->
                    windows.value[id]?.let { releaseWindow(id, it.key, removed = true) }
                }
            }
        }
        created.refresh()

        val pushed = ListsFeed(
            api,
            created,
            child,
            onMarks = { savedMarks.poll() },
            onNotice = { notice -> inboxStore.onNotice(notice) },
            onInbox = { inboxStore.onStreamEvent() },
            onPluginEvent = hub::onListsEvent,
            onPeerRemoved = hub::forget,
        )
        listsFeed = pushed
        feed = child.launch { pushed.run() }
        poll = scope.launch { pollLoop(created, savedMarks) }
        emitConnectionState("connecting", url)
        return created
    }

    fun uninstall() {
        browser.close()
        device.clear()
        closeAllTerminals()
        poll?.cancel()
        poll = null
        feed?.cancel()
        feed = null
        listsFeed = null
        val closing = windows.value
        windows.value = emptyMap()
        val finalWrites = closing.values.map { it.shutdown() } + listOfNotNull(_store.value?.captureFinalFlush())
        _store.value?.clear()
        _store.value = null
        presenter = null
        marks = null
        plugins = null
        _inbox.value = null
        storeScope?.cancel()
        storeScope = null
        val previousTimelines = timelines
        timelines = null
        writeAfterClose(finalWrites, previousTimelines)
        connection?.close()
        connection = null
        detached = false
        emitConnectionState("disconnected", "")
    }

    internal fun sessionStore(sessionId: String?): SessionStore? =
        sessionId?.let { windows.value[it]?.store } ?: _store.value

    /** Called on hostDispatcher. Hand off the stream before the new reader subscribes.
     * The main store keeps the only list poll, route table, device and notifications. */
    internal fun openWindow(main: SessionStore, server: RiffetApi, sessionId: String, key: String): Boolean {
        val session = main.list.value.sessions.firstOrNull { it.id == sessionId } ?: return false
        val parent = storeScope?.coroutineContext?.get(Job) ?: return false
        if (key.isBlank() || ':' in key || windows.value.size + 1 >= WORKSPACE_PANE_BUDGET_MAX_PANES ||
            sessionId in windows.value || windows.value.values.any { it.key == key }) return false
        val child = CoroutineScope(SupervisorJob(parent) + hostDispatcher + failures)
        val store = SessionStore(api = server, scope = child, routingOwner = main, timelineCache = timelines)
        val window = ConversationWindow(key, store, child)
        if (main.openSession.value.sessionId == sessionId) {
            val flush = main.captureFinalFlush()
            main.closeSelected()
            writeAfterClose(listOf(flush))
        }
        windows.value += sessionId to window
        store.select(session)
        child.launch {
            store.connection.collect { state ->
                if (windows.value[sessionId] === window) {
                    emitConnectionState(state::class.simpleName.orEmpty().lowercase(), server.baseUrl, "window:$key:connection")
                }
            }
        }
        observeConversation(store, child, TimelinePresenter(store, child, withOutputs = true), server, _inbox.value) { type, payload ->
            if (windows.value[sessionId] === window) onEvent("window:$key:$type", payload)
        }
        return true
    }

    internal fun closeWindow(sessionId: String, key: String) = runBlocking(hostDispatcher) {
        releaseWindow(sessionId, key)
    }

    private fun releaseWindow(sessionId: String, key: String, removed: Boolean = false) {
        val window = windows.value[sessionId]?.takeIf { it.key == key } ?: return
        windows.value -= sessionId
        val flush = window.shutdown()
        if (removed) onEvent("window:$key:removed", "{}") else writeAfterClose(listOf(flush))
    }

    /** Serialize the selection check with select() and the start of send/stop on the store dispatcher. */
    internal fun <T> storeCommand(
        baseUrl: String?,
        sessionId: String? = null,
        action: suspend (SessionStore, RiffetApi) -> T,
    ): T {
        val installed = sessionStore(sessionId)
        val server = api
        val opened = installed?.openSession?.value
        return runBlocking(hostDispatcher) {
            check(installed != null && server != null && installed === sessionStore(sessionId) && api === server &&
                server.baseUrl == baseUrl?.trimEnd('/') && _store.value?.unauthenticated?.value == false &&
                !installed.unauthenticated.value) {
                L10n.uiText("composer.error.sessionMissing")
            }
            if (sessionId != null) {
                val current = installed.openSession.value
                check(current.epoch == opened?.epoch && current.selected?.id == sessionId && current.sessionId == sessionId) {
                    L10n.uiText("composer.error.sessionMissing")
                }
            }
            action(installed, server)
        }
    }

    fun poke() {
        if (detached) return
        device.kick()
        listsFeed?.kick()
        pokes.trySend(Unit)
        plugins?.refreshAll()
        _inbox.value?.refresh()
    }

    fun openTerminal(
        terminalId: String,
        clientId: String,
        onClipboardWrite: ((TerminalClipboardWrite) -> Unit)? = null,
    ): Boolean {
        val activeApi = api ?: return false
        terminals.remove(terminalId)?.close()
        var cols = 100
        var rows = 40
        val conn = TerminalConnection(
            api = activeApi,
            terminalId = terminalId,
            clientId = clientId,
            scope = scope,
            onOutput = { data, fresh ->
                onTerminalOutput(terminalId, data.encodeToByteArray(), fresh, cols, rows)
            },
            onSnapshotGrid = { c, r ->
                cols = c
                rows = r
            },
            maxScrollbackRows = TERMINAL_KEPT_ROWS_MAC,
            onClipboardWrite = onClipboardWrite,
        )
        terminals[terminalId] = conn
        conn.start()
        return true
    }

    fun sendTerminalBytes(terminalId: String, bytes: ByteArray): Boolean {
        val conn = terminals[terminalId] ?: return false
        return conn.trySendInput(bytes.decodeToString())
    }

    fun resizeTerminal(terminalId: String, cols: Int, rows: Int): Boolean {
        val conn = terminals[terminalId] ?: return false
        conn.requestSize(cols, rows)
        return true
    }

    fun closeTerminal(terminalId: String): Boolean {
        val removed = terminals.remove(terminalId) ?: return false
        removed.close()
        return true
    }

    private fun closeAllTerminals() {
        val list = terminals.values.toList()
        terminals.clear()
        list.forEach { runCatching { it.close() } }
    }

    fun close() {
        uninstall()
        scope.cancel()
    }

    fun snapshotSummaryJson(): String {
        val currentStore = _store.value
        val listState = currentStore?.list?.value
        val selected = currentStore?.selected?.value
        val inboxState = _inbox.value?.state?.value
        val inboxCount = (inboxState?.questions?.size ?: 0) + (inboxState?.notices?.size ?: 0)
        return RiffetJson.instance.encodeToString(
            buildJsonObject {
                put("detached", detached)
                put("baseUrl", api?.baseUrl.orEmpty())
                put("connected", !detached && api != null && currentStore?.unauthenticated?.value != true)
                put("unauthenticated", currentStore?.unauthenticated?.value == true)
                put("selectedSessionId", selected?.id.orEmpty())
                put("sessionCount", listState?.sessions?.size ?: 0)
                put("projectCount", listState?.projects?.size ?: 0)
                put("inboxCount", inboxCount)
            },
        )
    }

    private fun attachStateObservers(
        created: SessionStore,
        inboxStore: InboxStore?,
        child: CoroutineScope,
    ) {
        val activeApi = api
        val baseUrl = activeApi?.baseUrl.orEmpty()
        child.launch {
            created.connection.collect { state ->
                if (_store.value === created) emitConnectionState(state::class.simpleName.orEmpty().lowercase(), baseUrl)
            }
        }
        child.launch {
            var previous = emptyMap<String, SessionState>()
            created.list.collect { listState ->
                val payload = RiffetJson.instance.encodeToString(
                    buildJsonObject {
                        put("baseUrl", baseUrl)
                        put("sessionCount", listState.sessions.size)
                        put("projectCount", listState.projects.size)
                        put("sessions", buildJsonArray {
                            listState.sessions.forEach { s ->
                                add(buildJsonObject {
                                    put("id", s.id)
                                    put("title", s.displayTitle ?: s.title)
                                    put("projectId", s.projectId)
                                    put("backend", s.backendId?.toString().orEmpty())
                                    put("status", s.state.name.lowercase())
                                    put("updatedAt", s.lastActivityAt ?: s.updatedAt)
                                    put("pinned", s.pinnedAt != null)
                                    put("archived", s.archivedAt != null)
                                })
                            }
                        })
                        put("projects", buildJsonArray {
                            listState.projects.forEach { p ->
                                add(buildJsonObject {
                                    put("id", p.id)
                                    put("name", p.name)
                                    put("path", p.cwd)
                                    put("systemProject", p.system != null || p.isAssistant || p.isQuickChat)
                                    put("archived", p.archivedAt != null)
                                })
                            }
                        })
                    },
                )
                if (_store.value !== created) return@collect
                onEvent("lists", payload)
                if (listState.loaded && listState.error == null) {
                    for ((session, kind) in sessionAlerts(previous, listState.sessions)) {
                        onEvent("session_alert", buildJsonObject {
                            put("baseUrl", baseUrl)
                            put("sessionId", session.id)
                            put("title", session.displayTitle ?: session.title)
                            put("kind", kind.name.lowercase())
                        }.toString())
                    }
                    previous = listState.sessions.associate { it.id to it.state }
                }
            }
        }
        observeConversation(created, child, presenter, activeApi, inboxStore) { type, payload ->
            if (_store.value === created) onEvent(type, payload)
        }
        if (inboxStore != null) {
            child.launch {
                inboxStore.state.collect { state ->
                    val payload = RiffetJson.instance.encodeToString(
                        buildJsonObject {
                            put("baseUrl", baseUrl)
                            put("count", state.questions.size + state.notices.size)
                        },
                    )
                    if (_store.value === created) onEvent("inbox", payload)
                }
            }
        }
    }

    private fun observeConversation(
        created: SessionStore,
        child: CoroutineScope,
        presenter: TimelinePresenter?,
        activeApi: RiffetApi?,
        inboxStore: InboxStore?,
        emit: (String, String) -> Unit,
    ) {
        val baseUrl = activeApi?.baseUrl.orEmpty()
        child.launch {
            created.openSession.map { Triple(it.selected?.id.orEmpty(), it.working, it.runs.size) }
                .distinctUntilChanged().collect { (id, working, runs) ->
                    val payload = buildJsonObject {
                        put("baseUrl", baseUrl)
                        put("sessionId", id)
                        put("working", working)
                        put("eventCount", presenter?.content?.value?.grouping?.rows?.size ?: 0)
                        put("runCount", runs)
                    }
                    emit("session_core", payload.toString())
                }
        }
        if (activeApi != null) child.launch {
            created.observeComposer(activeApi) { payload ->
                emit("composer", payload)
            }
        }
        child.launch {
            presenter?.content?.collect { frame ->
                if (frame == null) return@collect
                val payload = RiffetJson.instance.encodeToString(
                    buildJsonObject {
                        put("baseUrl", baseUrl)
                        put("sessionId", frame.sessionId.orEmpty())
                        put("loaded", frame.loaded)
                        put("showsWorking", frame.showsWorking)
                        put("step", frame.step.orEmpty())
                        put("rows", buildJsonArray {
                            frame.grouping.rows.forEach { row ->
                                when (row) {
                                    is TimelineRow.Single -> add(serializeTimelineItem(row.key, row.item, row.settled))
                                    is TimelineRow.Process -> add(buildJsonObject {
                                        put("key", row.key)
                                        put("kind", "process")
                                        put("running", row.running)
                                        put("expanded", !row.canAutoFold)
                                        put("stopped", row.stopped)
                                        put("toolCount", row.toolCount)
                                        put("issueCount", row.issueCount)
                                        put("text", row.answerText.orEmpty())
                                        put("items", buildJsonArray {
                                            row.items.forEach { item ->
                                                add(serializeTimelineItem(item.key, item, row.settled))
                                            }
                                        })
                                    })
                                    is TimelineRow.Trigger -> add(buildJsonObject {
                                        put("key", row.key)
                                        put("kind", "trigger")
                                        put("text", row.notices.joinToString("\n") { it.title })
                                    })
                                }
                            }
                            if (frame.todos.isNotEmpty()) add(buildJsonObject {
                                put("key", "win:todos")
                                put("kind", "plan")
                                put("text", formatTodos(frame.todos))
                            })
                        })
                    },
                )
                emit("timeline", payload)
            }
        }
        if (inboxStore != null) {
            child.launch {
                created.observeInteractions(baseUrl, inboxStore) { payload ->
                    emit("interaction", payload)
                }
            }
        }
    }

    private suspend fun pollLoop(created: SessionStore, savedMarks: SessionMarks) {
        var failures = 0
        while (true) {
            failures = try {
                created.pollSessions()
                0
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log("win-host", "poll failed ${error::class.simpleName}: ${error.message}")
                failures + 1
            }
            try {
                savedMarks.poll()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log("win-host", "marks poll failed ${error::class.simpleName}: ${error.message}")
            }
            val busy = created.list.value.sessions.any { it.archivedAt == null && it.state.active }
            val interval = when {
                foreground -> ListPolling.foregroundDelay(created, failures)
                busy -> ListPolling.backgroundDelay(created, ACTIVE_POLL_MILLIS)
                else -> ListPolling.backgroundDelay(created, QUIET_POLL_MILLIS)
            }
            withTimeoutOrNull(interval) { pokes.receive() }
        }
    }

    private fun writeAfterClose(finalWrites: List<suspend () -> Unit>, closingTimelines: TimelineCache? = null) {
        val finalizer = CoroutineScope(SupervisorJob() + hostDispatcher + failures)
        val previous = cacheFinalizer
        cacheFinalizer = finalizer.launch {
            previous?.join()
            try {
                finalWrites.forEach { it() }
            } finally {
                closingTimelines?.close()
            }
        }.also { it.invokeOnCompletion { finalizer.cancel() } }
    }

    private fun serializeTimelineItem(key: String, item: TimelineItem, settled: Boolean) = buildJsonObject {
        put("key", key)
        put("settled", settled)
        when (item) {
            is TimelineItem.User -> {
                put("kind", "user")
                put("text", item.text)
                if (!item.senderName.isNullOrBlank()) put("sender", item.senderName)
                if (item.attachments.isNotEmpty()) put("attachments", buildJsonArray {
                    for (file in item.attachments) add(buildJsonObject {
                        put("name", file.name)
                        file.id?.let { put("id", it) }
                        file.mimeType?.let { put("mimeType", it) }
                        file.type?.let { put("type", it) }
                    })
                })
                val references = item.references.map { "@${it.title}" }
                if (references.isNotEmpty()) put("detail", references.joinToString(" · "))
            }
            is TimelineItem.Assistant -> {
                put("kind", "assistant")
                put("text", item.text)
            }
            is TimelineItem.Thought -> {
                put("kind", if (item.channel == ReasoningChannel.NARRATION) "narration" else "thinking")
                put("text", item.text)
            }
            is TimelineItem.Tool -> {
                val view = toolPresentation(item, root = null, stale = settled)
                put("kind", if (view.opensSubagent) "agent" else "tool")
                put("title", view.title)
                put("running", view.running)
                if (view.failed) put("status", "failed")
                if (!view.opensSubagent) put("tool", buildJsonObject {
                    val row = view.row
                    put("icon", row.icon)
                    put("verb", row.verb)
                    put("primaryKind", row.primaryKind)
                    put("primary", if (row.primaryKind == "path") splitToolPath(row.primary).name else row.primary)
                    if (row.primaryKind == "path") put("path", row.primary)
                    row.prefix?.let { put("prefix", it) }
                    row.secondary?.let { put("secondary", it) }
                    row.lineRange?.let { put("lineRange", it) }
                    row.lineCount?.let { put("lineCount", it) }
                    row.extraCommands?.let { put("extraCommands", it) }
                    row.extraFiles?.let { put("extraFiles", it) }
                    if (view.dangling) put("dangling", true)
                    if (view.showsDiffStats) {
                        put("added", view.added)
                        put("removed", view.removed)
                    }
                })
                val body = buildList {
                    view.detail?.let { add(it) }
                    view.command?.let { add(it) }
                    if (view.showsDiffStats) add("+${view.added} −${view.removed}")
                    for (location in view.locations) add(location.path + (location.line?.let { ":$it" } ?: ""))
                    for (block in view.blocks) when (block) {
                        is ToolBlock.Text -> add(block.text)
                        is ToolBlock.QuestionAnswer -> {
                            block.question?.let { add(it) }
                            addAll(block.answers.ifEmpty { block.options })
                        }
                        is ToolBlock.Diff -> block.path?.let { add(it) }
                        is ToolBlock.Terminal -> add(block.terminalId)
                        is ToolBlock.Image -> if (inlineImage(block.image.dataUrl) == null) add(block.image.placeholder)
                    }
                }
                put("text", body.joinToString("\n"))
                val images = view.images.mapNotNull { inlineImage(it.dataUrl) }
                if (images.isNotEmpty()) put("images", buildJsonArray { images.forEach { add(it) } })
            }
            is TimelineItem.Status -> {
                put("kind", "status")
                put("text", item.text)
                put("status", item.tone.name.lowercase())
                if (!item.detail.isNullOrBlank()) put("detail", item.detail)
            }
            is TimelineItem.Image -> {
                put("kind", "image")
                put("text", inlineImage(item.src).orEmpty())
            }
            is TimelineItem.TaskNotification -> {
                put("kind", "notification")
                put("title", item.title)
                put("status", item.status.name.lowercase())
                put("text", listOfNotNull(item.command, item.detail).distinct().joinToString("\n"))
            }
            is TimelineItem.Plan -> {
                put("kind", "plan")
                put("text", formatTodos(todoEntries(item)))
            }
            is TimelineItem.Activity -> {
                val activity = activityView(item.activity)
                put("kind", "activity")
                put("text", activity.summary)
                put("running", activity.running)
                put("detail", item.activity.detail)
            }
        }
    }

    private fun inlineImage(src: String?) = src?.takeIf {
        it.startsWith("data:image/") && it.length <= FILE_BUDGET_PREVIEW_EMBEDDED_IMAGE_BYTES * 4 / 3
    }

    private fun formatTodos(todos: List<TodoEntry>) = todos.joinToString("\n") {
        val marker = when (it.status) {
            TodoStatus.PENDING -> "○"
            TodoStatus.IN_PROGRESS -> "◉"
            TodoStatus.COMPLETED -> "✓"
        }
        "$marker ${it.content}"
    }

    private fun emitConnectionState(state: String, url: String, type: String = "connection") {
        onEvent(
            type,
            RiffetJson.instance.encodeToString(
                buildJsonObject {
                    put("state", state)
                    put("baseUrl", url)
                },
            ),
        )
    }

    private fun emitError(code: String, message: String) {
        onEvent(
            "error",
            RiffetJson.instance.encodeToString(
                buildJsonObject {
                    put("code", code)
                    put("message", message)
                },
            ),
        )
    }

    private companion object {
        const val ACTIVE_POLL_MILLIS = 10_000L
        const val QUIET_POLL_MILLIS = LIST_POLL_MS_BACKGROUND.toLong()
    }
}
