package riffet.ui.plugins

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import riffet.contracts.NativeBackendCatalogEntry
import riffet.i18n.L10n
import riffet.shared.AgentRoster
import riffet.shared.IconPathCache
import riffet.shared.ListsStreamEvent
import riffet.shared.PluginApproval
import riffet.shared.PluginDescriptor
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.ViewDeclaration
import riffet.shared.activatePluginView
import riffet.shared.backends
import riffet.shared.decidePluginApproval
import riffet.shared.localizedPluginText
import riffet.shared.pluginApprovals
import riffet.shared.pluginFile
import riffet.shared.pluginInventory
import kotlin.time.Clock
import kotlin.time.Instant

// Per-server plugin state shared by Android, iPhone and the Mac (docs/design/plugin-clients.md §5.1). Nothing here
// polls: a store reads when it is asked to and again when the server's lists stream says its subject moved.
// Messages are the server's own words (or null); the screen supplies the generic fallback text.

/** Runs [run] again once if asked while it is running, so a burst of events costs one read after the current one. */
internal class Refresher(private val scope: CoroutineScope, private val run: suspend () -> Unit) {
    private var job: Job? = null
    private var again = false

    fun request() {
        if (job?.isActive == true) {
            again = true
            return
        }
        job = scope.launch {
            do {
                again = false
                run()
            } while (again)
        }
    }
}

internal fun Throwable.pluginMessage(): String? = when (this) {
    is RiffetUnauthenticatedException -> L10n.uiText("auth.deviceRevoked")
    is RiffetHttpException -> L10n.serverError(code, params, serverMessage).takeIf { it.isNotBlank() }
    else -> message?.takeIf { it.isNotBlank() }
}

/* ----------------------------------------------------------------------------------------- */
/* Plugin directory                                                                           */
/* ----------------------------------------------------------------------------------------- */

data class PluginDirectoryState(
    /** `GET /api/integrations` in precedence order, already filtered to what this client can draw. */
    val plugins: List<PluginDescriptor> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
)

/** The plugin descriptors of one server. [onIntegrationsChanged] re-reads them once they have been read at all. */
class PluginDirectoryStore(private val api: RiffetApi, scope: CoroutineScope) {
    private val _state = MutableStateFlow(PluginDirectoryState())
    val state: StateFlow<PluginDirectoryState> = _state.asStateFlow()

    private var requested = false
    private val refresher = Refresher(scope) {
        _state.update { it.copy(loading = true) }
        try {
            val plugins = api.pluginInventory().integrations
            _state.update { it.copy(plugins = plugins, loaded = true, error = null) }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            _state.update { it.copy(error = failure.pluginMessage() ?: "") }
        } finally {
            _state.update { it.copy(loading = false) }
        }
    }

    /** Reads now. */
    fun refresh() {
        requested = true
        refresher.request()
    }

    /** Reads when nothing has been read yet. */
    fun ensureLoaded() {
        if (!_state.value.loaded && !_state.value.loading) refresh()
    }

    fun plugin(id: String): PluginDescriptor? = _state.value.plugins.firstOrNull { it.id == id }

    internal fun onIntegrationsChanged() {
        if (requested) refresher.request()
    }
}

/* ----------------------------------------------------------------------------------------- */
/* Agent roster                                                                               */
/* ----------------------------------------------------------------------------------------- */

data class AgentRosterState(
    val roster: AgentRoster = AgentRoster(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
)

/**
 * `/api/backends` merged with the plugins' declared Agents (see [AgentRoster]). It listens to [plugins], so a plugin
 * that is switched on or off reaches the roster through both the catalog and the declarations.
 */
class AgentRosterStore(private val api: RiffetApi, private val plugins: PluginDirectoryStore, scope: CoroutineScope) {
    private val _state = MutableStateFlow(AgentRosterState())
    val state: StateFlow<AgentRosterState> = _state.asStateFlow()

    private var catalog: List<NativeBackendCatalogEntry> = emptyList()
    private var declared: List<PluginDescriptor> = emptyList()
    private var requested = false
    private var recheck = false

    private val refresher = Refresher(scope) {
        val probe = recheck
        recheck = false
        _state.update { it.copy(loading = true) }
        try {
            catalog = api.backends(probe)
            plugins.ensureLoaded()
            rebuild(loaded = true, error = null)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            _state.update { it.copy(error = failure.pluginMessage() ?: "") }
        } finally {
            _state.update { it.copy(loading = false) }
        }
    }

    init {
        scope.launch {
            plugins.state.map { it.plugins }.distinctUntilChanged().collect { next ->
                declared = next
                if (requested) rebuild()
            }
        }
        scope.launch {
            L10n.changes.collect { if (requested) rebuild() }
        }
    }

    /** Reads the catalog. [recheckMissing] re-probes CLIs that were missing, as the agent picker does when it opens. */
    fun refresh(recheckMissing: Boolean = false) {
        requested = true
        if (recheckMissing) recheck = true
        refresher.request()
    }

    fun ensureLoaded() {
        if (!_state.value.loaded && !_state.value.loading) refresh()
    }

    internal fun onIntegrationsChanged() {
        if (requested) refresher.request()
    }

    private fun rebuild(loaded: Boolean = _state.value.loaded, error: String? = _state.value.error) {
        val next = AgentRoster(catalog, declared, L10n.locale)
        _state.update { current ->
            val roster = if (next == current.roster) current.roster else next
            if (roster === current.roster && loaded == current.loaded && error == current.error) current
            else current.copy(roster = roster, loaded = loaded, error = error)
        }
    }
}

/* ----------------------------------------------------------------------------------------- */
/* Approvals                                                                                  */
/* ----------------------------------------------------------------------------------------- */

/** What happened to the last decision; [consumeOutcome][PluginApprovalStore.consumeOutcome] clears it once shown. */
data class PluginApprovalOutcome(
    val key: String,
    val failed: Boolean,
    /** The plugin's answer in the current language on success, the server's error text on failure; may be null. */
    val message: String?,
)

data class PluginApprovalsState(
    val approvals: List<PluginApproval> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    /** [PluginApproval.key]s whose decision is in flight; their buttons stay disabled. */
    val deciding: Set<String> = emptySet(),
    val outcome: PluginApprovalOutcome? = null,
)

/** Most open approvals a store keeps; the server bounds them per plugin, this bounds what a phone holds in all. */
const val PLUGIN_APPROVALS_KEPT = 200

/**
 * The open approvals of one server. It reads when asked and again on each `plugin-approvals` event whose revision is
 * newer than the last seen (a stream that redials replays nothing, so the host calls [refresh] after a reconnect or
 * when the app returns). A decision is sent once per approval at a time and the server's list stays the authority:
 * the list is read again after every answer, including a refusal.
 */
class PluginApprovalStore(private val api: RiffetApi, private val scope: CoroutineScope) {
    private val _state = MutableStateFlow(PluginApprovalsState())
    val state: StateFlow<PluginApprovalsState> = _state.asStateFlow()

    private var requested = false
    private var lastRevision = Long.MIN_VALUE

    private val refresher = Refresher(scope) {
        _state.update { it.copy(loading = true) }
        try {
            val approvals = api.pluginApprovals().take(PLUGIN_APPROVALS_KEPT)
            _state.update { it.copy(approvals = approvals, loaded = true, error = null) }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            _state.update { it.copy(error = failure.pluginMessage() ?: "") }
        } finally {
            _state.update { it.copy(loading = false) }
        }
    }

    fun refresh() {
        requested = true
        refresher.request()
    }

    fun ensureLoaded() {
        if (!_state.value.loaded && !_state.value.loading) refresh()
    }

    /** Sends [actionId] for [approval]; ignored while a decision for it is already in flight. */
    fun decide(approval: PluginApproval, actionId: String) {
        val key = approval.key
        if (key in _state.value.deciding) return
        _state.update { it.copy(deciding = it.deciding + key, outcome = null) }
        scope.launch {
            var outcome: PluginApprovalOutcome
            try {
                val result = api.decidePluginApproval(approval.pluginId, approval.id, actionId)
                outcome = PluginApprovalOutcome(key, failed = false, message = localizedPluginText(result.message, L10n.locale))
                _state.update { it.copy(approvals = it.approvals.filterNot { item -> item.key == key }) }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                outcome = PluginApprovalOutcome(key, failed = true, message = failure.pluginMessage())
            }
            _state.update { it.copy(deciding = it.deciding - key, outcome = outcome) }
            refresh()
        }
    }

    fun consumeOutcome() {
        _state.update { it.copy(outcome = null) }
    }

    internal fun onEvent(revision: Long?) {
        if (revision != null) {
            if (revision <= lastRevision) return
            lastRevision = revision
        }
        if (requested) refresher.request()
    }
}

/* ----------------------------------------------------------------------------------------- */
/* One server, and all of them                                                                */
/* ----------------------------------------------------------------------------------------- */

/**
 * Everything plugin-related the UI reads from one server. Owns a child of [parentScope] that every store and
 * collector here launches on, so [PluginHub.forget] can cancel exactly this server's work (and nothing else's)
 * when its link goes away — before this, every `PluginServer` shared the hub's own scope and never stopped.
 */
class PluginServer(val serverId: String, internal val api: RiffetApi, parentScope: CoroutineScope) {
    private val scope = CoroutineScope(SupervisorJob(parentScope.coroutineContext[Job]) + Dispatchers.Main.immediate)

    fun belongsTo(api: RiffetApi): Boolean = this.api === api

    /** The phone directory only manages the server it is paired with. */
    fun phoneEntry(plugin: PluginDescriptor, allowManagement: Boolean, mail: Boolean, web: Boolean): PhonePluginEntry =
        phonePluginEntry(entryWebBase, plugin, allowManagement, mail, web)

    internal val entryWebBase = if (serverId.isEmpty() && api.targetServerId == null) riffet.shared.webBase(api.baseUrl)?.trimEnd('/') else null
    val agentSettingsUrl: String? get() = entryWebBase?.plus("/settings/providers")

    @Throws(Exception::class)
    suspend fun botAccounts(plugin: PluginDescriptor): PluginBots = readPluginBots(plugin)

    val plugins = PluginDirectoryStore(api, scope)
    val agents = AgentRosterStore(api, plugins, scope)
    val approvals = PluginApprovalStore(api, scope)
    val icons = IconPathCache(api)

    private val data = MutableSharedFlow<String>(extraBufferCapacity = 16, onBufferOverflow = kotlinx.coroutines.channels.BufferOverflow.DROP_OLDEST)

    /** Raw `plugin-data` frames, for a view that renders what its plugin pushes. */
    val dataEvents: SharedFlow<String> = data.asSharedFlow()

    /** The plugin page state of [pluginId] on this server; one per open page, released with its [scope] (Compose: a `remember`ed scope the caller cancels). */
    fun pageController(pluginId: String, root: String? = null, kinds: List<String> = emptyList(), scope: CoroutineScope = this.scope): PluginPageController =
        PluginPageController(api, scope, pluginId, root, kinds, directory = plugins)

    /**
     * [pageController] for a host with no [CoroutineScope] of its own to pass in (SKIE does not export the
     * default-argument overload above to Swift): owns a child scope of this server's, released by
     * [PluginPageController.close] — call it when the page closes, same as a Compose caller cancelling its own.
     */
    fun pageController(pluginId: String, root: String?, kinds: List<String>): PluginPageController {
        val child = CoroutineScope(SupervisorJob(scope.coroutineContext[Job]) + Dispatchers.Main.immediate)
        return PluginPageController(api, child, pluginId, root, kinds, ownedScope = child, directory = plugins)
    }

    /** Isolated L3 web-view bridge for hosts without a [CoroutineScope] (iOS `WKWebView`), released by [PluginBridgeSession.close]. */
    fun bridgeSession(
        plugin: PluginDescriptor,
        view: ViewDeclaration,
        baseStyleVersion: Int,
        viewport: String,
        pointer: String,
        contextProvider: () -> PluginBridgeContext,
        themeProvider: () -> PluginBridgeTheme,
        activeProvider: () -> Boolean,
        onNotify: (String, String) -> Unit,
        onOpenExternal: (String) -> Unit,
        send: (String) -> Unit,
    ): PluginBridgeSession {
        val child = CoroutineScope(SupervisorJob(scope.coroutineContext[Job]) + Dispatchers.Main.immediate)
        val services = DefaultPluginBridgeServices(
            api = api,
            contextProvider = contextProvider,
            themeProvider = themeProvider,
            activeProvider = activeProvider,
            onNotify = onNotify,
            onOpenExternal = onOpenExternal,
        )
        val dispatcher = PluginBridgeDispatcher(
            scope = child,
            grant = PluginBridgeGrant.from(plugin, view),
            services = services,
            baseStyleVersion = baseStyleVersion,
            viewport = viewport,
            pointer = pointer,
            send = send,
            dataEvents = dataEvents,
        )
        return PluginBridgeSession(dispatcher, child)
    }

    /** Best-effort server activation before loading an isolated web view; rethrows unauthenticated/cancellation errors. */
    @Throws(Exception::class)
    suspend fun activateWebView(pluginId: String, viewId: String) {
        try {
            api.activatePluginView(pluginId, viewId)
        } catch (unauth: RiffetUnauthenticatedException) {
            throw unauth
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            // Non-fatal when the plugin is already active or older servers omit this endpoint.
        }
    }

    /** Reads a plugin's bundled web entry through the authenticated Ktor client (TLS pinning, mTLS, linked servers). */
    @Throws(Exception::class)
    suspend fun readWebEntry(pluginId: String, path: String, versionKey: String?): ByteArray =
        api.pluginFile(pluginId, path, versionKey = versionKey)

    internal fun onEvent(event: ListsStreamEvent.Plugin) {
        when (event) {
            ListsStreamEvent.Integrations -> {
                icons.invalidate()
                plugins.onIntegrationsChanged()
                agents.onIntegrationsChanged()
            }
            is ListsStreamEvent.PluginApprovals -> approvals.onEvent(event.revision)
            is ListsStreamEvent.PluginData -> data.tryEmit(event.data)
        }
    }

    /** Stops every store and controller this server owns, including a page opened over the no-scope [pageController]. */
    internal fun close() {
        scope.cancel()
    }
}

/** Swift-callable handle over [PluginBridgeDispatcher] owning a child [CoroutineScope] released by [close]. */
class PluginBridgeSession internal constructor(
    private val dispatcher: PluginBridgeDispatcher,
    private val ownedScope: CoroutineScope,
) {
    fun onMessage(raw: String) = dispatcher.onMessage(raw)
    fun pushContext(context: PluginBridgeContext) = dispatcher.pushContext(context)
    fun pushTheme(theme: PluginBridgeTheme) = dispatcher.pushTheme(theme)
    fun close() {
        dispatcher.close()
        ownedScope.cancel()
    }
}

/** One open approval and the server it came from, as [PluginHub.allApprovals] lists them. */
data class ServerApproval(val serverId: String, val approval: PluginApproval)

/** An expired approval is swept out of [PluginHub.allApprovals] at most this often even with nothing else changing. */
private const val APPROVAL_EXPIRY_SWEEP_MS = 30_000L

/**
 * The plugin state of every server this app talks to, keyed by server id (`""` is the entry server, as in
 * `HomeServerOption.id`). Route the lists stream into it: `ListsFeed(..., onPluginEvent = hub::onListsEvent)`.
 */
class PluginHub(private val api: RiffetApi, private val scope: CoroutineScope) {
    private val servers = LinkedHashMap<String, PluginServer>()

    /**
     * Every open approval across every server this hub knows (docs/design/plugin-clients.md §7: approvals are
     * now `serve` over links, not `deny`), sorted oldest first and already excluding one past its `expiresAt`.
     * Re-evaluated whenever a server's own approvals change and at least every [APPROVAL_EXPIRY_SWEEP_MS] besides,
     * so a bare timeout (nothing decided it) still clears the entry on its own. A server nobody has asked to load
     * approvals for (`approvals.ensureLoaded()`) contributes nothing — the caller that wants a server's approvals
     * included must ask for it, same as every other store here.
     */
    val allApprovals: StateFlow<List<ServerApproval>> get() = _allApprovals.asStateFlow()
    private val _allApprovals = MutableStateFlow<List<ServerApproval>>(emptyList())

    /** [allApprovals] that have not yet been decided (every entry, since a decided one is already gone from it). */
    val openApprovalCount: StateFlow<Int> get() = _openApprovalCount.asStateFlow()
    private val _openApprovalCount = MutableStateFlow(0)

    init {
        // Only tick the expiry sweep while at least one approval is open; an idle or dormant process
        // with no open approvals must not wake every 30s.
        scope.launch {
            _allApprovals.map { it.isNotEmpty() }.distinctUntilChanged().collectLatest { hasOpen ->
                if (!hasOpen) return@collectLatest
                while (true) {
                    delay(APPROVAL_EXPIRY_SWEEP_MS)
                    recomputeApprovals()
                }
            }
        }
    }

    /** The state of [serverId]; made on first use, over the request layer that targets that server. */
    fun server(serverId: String = ""): PluginServer = servers.getOrPut(serverId) {
        PluginServer(serverId, api.forServer(serverId.ifEmpty { null }), scope).also { created ->
            scope.launch { created.approvals.state.collect { recomputeApprovals() } }
        }
    }

    /** Sends [actionId] for [approval] on [serverId]; see [PluginApprovalStore.decide]. */
    fun decide(serverId: String, approval: PluginApproval, actionId: String) {
        server(serverId).approvals.decide(approval, actionId)
    }

    private fun recomputeApprovals() {
        val now = Clock.System.now()
        val entries = servers.entries
            .flatMap { (serverId, server) -> server.approvals.state.value.approvals.map { ServerApproval(serverId, it) } }
            .filter { entry -> !isExpired(entry.approval.expiresAt, now) }
            .sortedBy { it.approval.createdAt }
        _allApprovals.value = entries
        _openApprovalCount.value = entries.size
    }

    private fun isExpired(expiresAt: String?, now: Instant): Boolean {
        expiresAt ?: return false
        val parsed = runCatching { Instant.parse(expiresAt) }.getOrNull() ?: return false
        return parsed <= now
    }

    fun onListsEvent(serverId: String, event: ListsStreamEvent.Plugin) {
        // A server nobody asked about holds nothing worth refreshing.
        servers[serverId]?.onEvent(event)
    }

    /** The stream reconnected or the app came to the front: read again what has been read before. */
    fun refreshAll() {
        for (server in servers.values) {
            if (server.plugins.state.value.loaded) server.plugins.refresh()
            if (server.agents.state.value.loaded) server.agents.refresh()
            if (server.approvals.state.value.loaded) server.approvals.refresh()
        }
    }

    /** A server's link was removed: stop and drop what was kept for it. Call this when a peer disappears from the server list (`ListsFeed`'s `onPeerRemoved`), not only on an explicit unlink. */
    fun forget(serverId: String) {
        servers.remove(serverId)?.close()
        recomputeApprovals()
    }

    /** The plugin state of the server [sessionId] belongs to, from the same `objectServers` map the session list already keeps (`SessionListState.objectServers`, `ObjectServerLocator`); absent means the entry server. */
    fun serverFor(objectServers: Map<String, String>, sessionId: String): PluginServer = server(objectServers[sessionId].orEmpty())
}
