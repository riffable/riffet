package riffet.mac

import io.ktor.http.URLBuilder
import io.ktor.http.URLProtocol
import io.ktor.http.Url
import io.ktor.http.isSecure
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import riffet.cache.TimelineCache
import riffet.cache.ListCache
import riffet.cache.createLocalFiles
import riffet.cache.createTranscriptIndex
import riffet.contracts.AgentIds
import riffet.contracts.LIST_POLL_MS_BACKGROUND
import riffet.contracts.PluginCapabilities
import riffet.shared.AppLog
import riffet.shared.DeviceAppearanceSnapshot
import riffet.shared.DeviceControl
import riffet.shared.DeviceTokenStore
import riffet.shared.ForegroundAppearance
import riffet.shared.IssuedDevice
import riffet.contracts.TerminalAppearance
import riffet.contracts.TerminalClipboardWrite
import riffet.contracts.TERMINAL_KEPT_ROWS_MAC
import riffet.shared.TerminalConnection
import riffet.shared.RiffetApi
import riffet.shared.RiffetClientConfig
import riffet.shared.RiffetConnection
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.TransportPins
import riffet.shared.checkLinkManagementAccess
import riffet.shared.createLinkInvite
import riffet.shared.installRiffetClient
import riffet.shared.joinServerLink
import riffet.shared.platformHttpClient
import riffet.shared.proveDevice
import riffet.shared.serverOrigin
import riffet.ui.composer.DictationController
import riffet.ui.composer.DictationMicrophone
import riffet.ui.plugins.PluginHub
import riffet.ui.state.InboxStore
import riffet.ui.state.ListPolling
import riffet.ui.state.ListsFeed
import riffet.ui.state.SessionMarks
import riffet.ui.state.SessionStore
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.active
import riffet.ui.timeline.TimelinePresenter

/**
 * Synchronous secret storage, implemented by the app over the Keychain. Kept synchronous so Swift
 * implements it without bridging Kotlin's `suspend` methods.
 */
interface SecretStore {
    fun read(account: String): String?
    fun write(account: String, value: String?)
}

/** One server's device token in [secrets]. A Mac can be paired with several servers at once. */
class ServerTokenStore(private val secrets: SecretStore, private val baseUrl: String) : DeviceTokenStore {
    private val account = tokenAccount(baseUrl)

    override suspend fun loadPairings(): String? = secrets.read("$account:pairings")

    // Keep the standalone token: the Mac's server management also reads it directly.
    override suspend fun savePairings(value: String) = secrets.write("$account:pairings", value)

    override suspend fun load(): String? = secrets.read(account)

    /** Each store holds one server's token, so the token's origin is always that server's. */
    override suspend fun loadOrigin(): String? = if (load().isNullOrEmpty()) null else serverOrigin(baseUrl)

    override suspend fun save(token: String, origin: String) {
        secrets.write(account, token)
        secrets.write("$account:pairings", null)
    }

    override suspend fun clear() {
        secrets.write(account, null)
        secrets.write("$account:pairings", null)
    }

    override suspend fun loadServer(): String = baseUrl

    override suspend fun saveServer(baseUrl: String) = Unit
}

fun tokenAccount(baseUrl: String): String = "device-token:" + baseUrl.trimEnd('/').lowercase()

enum class LinkSavedServerResult { Linked, LocalPairingRequired, PeerUnverified }

/**
 * One extra window's conversation state: its own stream, transcript and presentation, on the host's
 * connection. The session lists, and the poll that refreshes them, stay with the main store.
 */
class WindowSession internal constructor(
    val store: SessionStore,
    val presenter: TimelinePresenter,
    private val scope: CoroutineScope,
    private val onClose: (WindowSession, suspend () -> Unit) -> Unit,
) {
    private var closed = false

    /** Redials a stream that died while the app was away; a live one is left alone. */
    internal fun wake() {
        val state = store.connection.value
        if (state is RiffetConnectionState.Reconnecting || state is RiffetConnectionState.Failed) store.retry()
    }

    /**
     * Stops the window's work and returns its last transcript write, frozen before `clear` cancels
     * the store's jobs. The host runs it in a scope that outlives this one.
     */
    internal fun shutdown(): suspend () -> Unit {
        if (closed) return {}
        closed = true
        val finalWrite = store.captureFinalFlush()
        store.clear()
        scope.cancel()
        return finalWrite
    }

    fun close() {
        onClose(this, shutdown())
    }
}

/**
 * The macOS app's process-scoped client state, the counterpart of Android's `RiffetHost`: the
 * connection, the session store with its device copy, and the session-list poll that turns state
 * transitions into [SessionStore.activity] (which the app turns into notifications) and keeps the
 * saved replies ([marks]) current.
 *
 * Unlike a phone there is no keep-alive to negotiate: the app polls faster while a window is in
 * front ([foreground]) or a conversation is mid-turn, and slowly otherwise.
 */
class MacHost(private val secrets: SecretStore) {
    /** A failed background job is logged; on Kotlin/Native an unhandled one would end the process. */
    private val failures = CoroutineExceptionHandler { _, error ->
        AppLog.log("app", "background failure ${error::class.simpleName}: ${error.message}")
    }
    private val scope = MainScope() + failures
    private val appearance = ForegroundAppearance(scope, "mac")
    private val device = MacDevice(scope, appearance)

    private val _store = MutableStateFlow<SessionStore?>(null)
    val store: StateFlow<SessionStore?> = _store.asStateFlow()

    private var storeScope: CoroutineScope? = null
    private var cacheFinalizer: Job? = null
    private var timelines: TimelineCache? = null
    private val windows = mutableListOf<WindowSession>()
    private var poll: Job? = null
    private var feed: Job? = null
    private var listsFeed: ListsFeed? = null
    private val pokes = Channel<Unit>(Channel.CONFLATED)

    var connection: RiffetConnection? = null
        private set

    /** The installed store's transcript presentation, computed off the main thread. */
    var presenter: TimelinePresenter? = null
        private set

    /** The installed server's saved replies, refreshed by the same poll as the session list. */
    var marks: SessionMarks? = null
        private set

    /** Plugin UI state for the installed server, same lifecycle as [marks] (docs/design/plugin-clients.md §5.1). */
    var plugins: PluginHub? = null
        private set

    /** Unified inbox store (`ask_user` questions and notices) for the installed server, same lifecycle as [store]. */
    private val _inbox = MutableStateFlow<InboxStore?>(null)
    val inbox: StateFlow<InboxStore?> = _inbox.asStateFlow()

    /** True while the installed store belongs to no server: it is empty, never polled, and has no [api]. */
    var detached: Boolean = false
        private set

    val api: RiffetApi? get() = if (detached) null else connection?.apiOrNull()

    fun configureAppearance(appVersion: String, apply: (String?, String?, String?) -> DeviceAppearanceSnapshot?) =
        appearance.configure(appVersion, DeviceControl.installationId, apply)

    fun appearanceForeground(active: Boolean) = appearance.foreground(active)

    fun configureDevice(appVersion: String, actions: MacDeviceActions) = device.configure(appVersion, actions)

    /** A permission or preference behind a device capability changed: report what is usable now. */
    fun refreshDevice() = device.refresh()

    @Throws(Exception::class)
    suspend fun deviceControlAllowed(api: RiffetApi): Boolean = device.controlAllowed(api)

    /** The app verifies the owner (Touch ID) before turning it on. */
    @Throws(Exception::class)
    suspend fun setDeviceControlAllowed(api: RiffetApi, enabled: Boolean): Boolean = device.setControlAllowed(api, enabled)

    @Throws(Exception::class)
    suspend fun appearanceAllowed(api: RiffetApi): Boolean = appearance.isAllowed(api)

    @Throws(Exception::class)
    suspend fun setAppearanceAllowed(api: RiffetApi, enabled: Boolean): Boolean = appearance.setAllowed(api, enabled)

    /** A composer's voice input on the current connection; null when not connected. */
    fun dictation(microphone: DictationMicrophone): DictationController? = api?.let { DictationController(it, scope, microphone) }

    var terminalAppearance: TerminalAppearance? = null
        set(value) { field = value; api?.terminalAppearance = value }

    var foreground: Boolean = true
        set(value) {
            if (field == value) return
            field = value
            if (detached) return
            if (value) {
                _store.value?.wake()
                windows.toList().forEach { it.wake() }
                poke()
            } else {
                flushAll()
            }
        }

    /** Starts writing every open transcript to the device, the main store's and each window's. */
    fun flushAll() {
        if (detached) return
        _store.value?.flush()
        windows.toList().forEach { it.store.flush() }
    }

    fun hasToken(baseUrl: String): Boolean = !secrets.read(tokenAccount(baseUrl)).isNullOrEmpty()

    fun saveToken(baseUrl: String, token: String) = secrets.write(tokenAccount(baseUrl), token)

    fun forgetToken(baseUrl: String) = secrets.write(tokenAccount(baseUrl), null)

    /** Uses the two saved device credentials without changing the installed workbench. */
    @Throws(Exception::class)
    suspend fun linkSavedServer(
        localUrl: String, peerUrl: String, localInbound: Boolean, peerInbound: Boolean,
    ): LinkSavedServerResult = withContext(Dispatchers.Default) {
        val local = Url(localUrl)
        val peer = Url(peerUrl)
        require(local.protocol == URLProtocol.HTTP && local.host == "127.0.0.1")
        require(peer.protocol == URLProtocol.HTTP || peer.protocol == URLProtocol.HTTPS)
        val localTokens = ServerTokenStore(secrets, localUrl)
        val localToken = localTokens.load()?.takeIf { it.isNotBlank() }
            ?: return@withContext LinkSavedServerResult.LocalPairingRequired
        val client = platformHttpClient {
            installRiffetClient()
            followRedirects = false
        }
        try {
            val entry = RiffetApi(client, localUrl, tokenProvider = { localToken }, direct = true)
            try {
                entry.checkLinkManagementAccess()
            } catch (_: RiffetUnauthenticatedException) {
                return@withContext LinkSavedServerResult.LocalPairingRequired
            }
            val peerTokens = ServerTokenStore(secrets, peerUrl)
            val peerToken = peerTokens.load()?.takeIf { it.isNotBlank() }
                ?: return@withContext LinkSavedServerResult.PeerUnverified
            val pin = TransportPins.fingerprintFor(serverOrigin(peerUrl))
                ?: if (peer.protocol.isSecure()) null else client.proveDevice(peerUrl, peerToken)?.tlsFingerprint
            if (!peer.protocol.isSecure() && pin == null) {
                return@withContext LinkSavedServerResult.PeerUnverified
            }
            val secureUrl = URLBuilder(peer).apply { protocol = URLProtocol.HTTPS; port = peer.port }.buildString().trimEnd('/')
            val peerClient = if (pin == null) client else platformHttpClient(pin) {
                installRiffetClient()
                followRedirects = false
            }
            val invite = try {
                val remote = RiffetApi(peerClient, secureUrl, tokenProvider = {
                    peerTokens.load()?.takeIf { it == peerToken } ?: throw RiffetUnauthenticatedException(null, "")
                }, direct = true)
                remote.createLinkInvite(peerUrl, peerInbound)
            } finally {
                if (peerClient !== client) peerClient.close()
            }
            entry.joinServerLink(invite, localInbound)
            LinkSavedServerResult.Linked
        } finally {
            client.close()
        }
    }

    /** Redeems a pairing code against [baseUrl] and stores the device token it returns. */
    @Throws(Exception::class)
    suspend fun pair(baseUrl: String, code: String, deviceName: String): IssuedDevice {
        val url = baseUrl.trimEnd('/')
        val pairing = RiffetConnection(ServerTokenStore(secrets, url))
        try {
            val issued = pairing.probe(url).pairDevice(code, deviceName)
            saveToken(url, issued.token)
            return issued
        } finally {
            pairing.close()
        }
    }

    /**
     * An empty store that belongs to no server, for the window that shows before one is connected.
     * It is never refreshed or polled and nothing is read or written for it; [api] stays null.
     * [install] replaces it.
     */
    fun installDetached(): SessionStore {
        uninstall()
        val url = "http://localhost:9"
        val next = RiffetConnection(ServerTokenStore(secrets, url))
        connection = next
        val api = next.connect(url)
        val child = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate + failures)
        storeScope = child
        val created = SessionStore(api = api, scope = child)
        presenter = TimelinePresenter(created, child, withOutputs = true)
        detached = true
        _store.value = created
        return created
    }

    /** A fresh connection and store for [baseUrl], replacing whatever was installed. */
    fun install(baseUrl: String): SessionStore {
        uninstall()
        val url = baseUrl.trimEnd('/')
        // The server withholds quick chats, pi and plugin Agents from clients that do not name the features.
        val next = RiffetConnection(
            ServerTokenStore(secrets, url),
            config = RiffetClientConfig(
                features = listOf("quick-chat", "pi-agent", "antigravity-agent", "projectless-tasks", riffet.contracts.SERVER_LINKS_FEATURE, riffet.contracts.LINKED_TEAM_FEATURE, AgentIds.PLUGIN_AGENTS_FEATURE),
                pluginCapabilities = PluginCapabilities.MACOS,
            ),
        )
        connection = next
        val api = next.connect(url)
        api.terminalAppearance = terminalAppearance
        val child = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate + failures)
        storeScope = child
        // The search index belongs to the conversations' device copy.
        val lists = ListCache(createLocalFiles(), api.baseUrl, previousWrites = cacheFinalizer)
        val lanes = TimelineCache(createLocalFiles(), api.baseUrl, index = createTranscriptIndex(api.baseUrl), previousWrites = cacheFinalizer)
        timelines = lanes
        val created = SessionStore(
            api = api, scope = child, listCache = lists, timelineCache = lanes,
            onPeerUnlinked = { id -> windows.toList().forEach { it.store.closeUnlinkedSession(id) } },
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
        AppLog.log("app", "store installed for $url")
        appearance.install(api) { connection === next && !created.unauthenticated.value }
        device.install(api) { connection === next && !created.unauthenticated.value }
        created.refresh()
        // Always connected: the server pushes list changes and the poll below is the fallback.
        val pushed = ListsFeed(
            api, created, child,
            onMarks = { savedMarks.poll() },
            onNotice = { notice -> inboxStore.onNotice(notice) },
            onInbox = { inboxStore.onStreamEvent() },
            onPluginEvent = hub::onListsEvent,
            onPeerRemoved = hub::forget,
        )
        listsFeed = pushed
        feed = child.launch { pushed.run() }
        poll = scope.launch { pollLoop(created, savedMarks) }
        return created
    }

    /**
     * The conversation state for one more window, or null while no server is installed. It shares
     * the connection and the device copies (one instance each behind one lock, so two stores never
     * race on its files or index) but runs no poll: the main store keeps the lists fresh. The
     * caller closes it when its window goes away; [uninstall] closes any left.
     */
    fun openWindowStore(): WindowSession? {
        val api = api ?: return null
        val main = _store.value ?: return null
        val parent = storeScope?.coroutineContext?.get(Job) ?: return null
        val child = CoroutineScope(SupervisorJob(parent) + Dispatchers.Main.immediate + failures)
        val created = SessionStore(api = api, scope = child, routingOwner = main, timelineCache = timelines)
        val window = WindowSession(created, TimelinePresenter(created, child, withOutputs = true), child) { closed, finalWrite ->
            windows.remove(closed)
            writeAfterClose(listOf(finalWrite))
        }
        windows += window
        return window
    }

    fun uninstall() {
        appearance.clear()
        device.clear()
        poll?.cancel()
        poll = null
        feed?.cancel()
        feed = null
        listsFeed = null
        val finalWrites = windows.toList().map { it.shutdown() } + listOfNotNull(_store.value?.captureFinalFlush())
        windows.clear()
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
    }

    /**
     * Runs the final transcript writes, then closes [closingTimelines]. They run in their own short scope: the
     * store scope they came from is cancelled, and [close] cancels this host's.
     */
    private fun writeAfterClose(finalWrites: List<suspend () -> Unit>, closingTimelines: TimelineCache? = null) {
        val finalizer = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate + failures)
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

    /** Asks the poll loop for a read now instead of at the end of its interval. */
    fun poke() {
        if (detached) return
        appearance.kick()
        device.kick()
        listsFeed?.kick()
        pokes.trySend(Unit)
        // The lists stream replays nothing on reconnect; read what was read before the gap again.
        plugins?.refreshAll()
        _inbox.value?.refresh()
    }

    /**
     * The terminal socket for [terminalId], on this host's scope. [onOutput] receives the server's
     * bytes as text; `fresh` marks the full-screen snapshot each connection starts with.
     */
    fun openTerminal(terminalId: String, clientId: String, onOutput: (String, Boolean, Int, Int) -> Unit): TerminalConnection? =
        openTerminal(terminalId, clientId, null, onOutput)

    fun openTerminal(
        terminalId: String,
        clientId: String,
        onClipboardWrite: ((TerminalClipboardWrite) -> Unit)?,
        onOutput: (String, Boolean, Int, Int) -> Unit,
    ): TerminalConnection? {
        val api = api ?: return null
        var columns = 100
        var rows = 40
        return TerminalConnection(api, terminalId, clientId, scope,
            onOutput = { data, fresh -> onOutput(data, fresh, columns, rows) },
            onSnapshotGrid = { cols, height -> columns = cols; rows = height },
            maxScrollbackRows = TERMINAL_KEPT_ROWS_MAC,
            onClipboardWrite = onClipboardWrite,
        ).also { it.start() }
    }

    /** Work that must outlive its caller, such as a notification action. */
    fun launch(block: suspend CoroutineScope.() -> Unit): Job = scope.launch(block = block)

    fun close() {
        uninstall()
        scope.cancel()
    }

    private suspend fun pollLoop(store: SessionStore, marks: SessionMarks) {
        var failures = 0
        while (true) {
            failures = try {
                store.pollSessions()
                0
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log("app", "poll failed ${error::class.simpleName}: ${error.message}")
                failures + 1
            }
            try {
                marks.poll()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log("app", "marks poll failed ${error::class.simpleName}: ${error.message}")
            }
            val busy = store.list.value.sessions.any { it.archivedAt == null && it.state.active }
            val interval = when {
                foreground -> ListPolling.foregroundDelay(store, failures)
                busy -> ListPolling.backgroundDelay(store, ACTIVE_POLL_MILLIS)
                else -> ListPolling.backgroundDelay(store, QUIET_POLL_MILLIS)
            }
            withTimeoutOrNull(interval) { pokes.receive() }
        }
    }

    private companion object {
        const val ACTIVE_POLL_MILLIS = 10_000L
        const val QUIET_POLL_MILLIS = LIST_POLL_MS_BACKGROUND.toLong()
    }
}
