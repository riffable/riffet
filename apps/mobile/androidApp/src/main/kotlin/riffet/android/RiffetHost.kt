package riffet.android

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import riffet.cache.ListCache
import riffet.cache.TimelineCache
import riffet.cache.createLocalFiles
import riffet.cache.createTranscriptIndex
import riffet.contracts.LIST_POLL_MS_BACKGROUND
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.shared.AppLog
import riffet.shared.AppLanguages
import riffet.shared.DeviceControl
import riffet.shared.NativeFeature
import riffet.shared.NativeFeatures
import riffet.shared.RiffetApi
import riffet.shared.RiffetClientConfig
import riffet.shared.RiffetConnection
import riffet.shared.restoreAndroid
import riffet.shared.clearLocalDnsCache
import riffet.shared.createServerDiscovery
import riffet.shared.createAppPreferences
import riffet.ui.composer.ComposerDrafts
import riffet.shared.createDeviceTokenStore
import riffet.shared.serverOrigin
import riffet.ui.composer.migrateLegacyOutbox
import riffet.ui.app.RiffetNavigation
import riffet.ui.app.InstalledWorkbench
import riffet.ui.app.Tempo
import riffet.ui.state.BackgroundWork
import riffet.ui.state.ExecutionTier
import riffet.ui.state.ExecutionTierController
import riffet.ui.state.ListPolling
import riffet.ui.state.SessionStore
import riffet.ui.state.RiffetConnectionState
import riffet.ui.state.currentStep
import riffet.ui.state.traced
import riffet.ui.platform.KeepAliveNotice
import riffet.ui.plugins.PluginHub
import riffet.contracts.AgentIds
import riffet.contracts.PluginCapabilities

/**
 * The app's process-scoped state: the connection, the session store and the navigation.
 *
 * The Activity is the short-lived part. Android destroys it on a back-out from the home screen, a
 * density or font change, or memory pressure, while the process — kept up by [RiffetSyncService] —
 * goes on. Holding the store here is what lets the open session's stream outlive all of those, so
 * returning to the app shows the live transcript instead of reconnecting and replaying it.
 *
 * It also watches every conversation, not only the open one: the session list is re-read on a
 * short interval, and a conversation that finishes, fails or starts waiting becomes a notification
 * ([RiffetNotifier]). The process is kept up for that while any conversation is mid-turn.
 */
object RiffetHost {
    private val scope = MainScope()
    internal val connectionScope: CoroutineScope get() = scope
    private lateinit var appContext: Context

    val navigation by lazy { RiffetNavigation() }
    val drafts by lazy { ComposerDrafts(createAppPreferences()) }
    private val tokens by lazy { createDeviceTokenStore() }
    val connection: RiffetConnection by lazy {
        RiffetConnection(
            tokens,
            http = null,
            config = RiffetClientConfig(
                features = listOf("pi-agent", "antigravity-agent", "projectless-tasks", riffet.contracts.SERVER_LINKS_FEATURE, AgentIds.PLUGIN_AGENTS_FEATURE),
                pluginCapabilities = PluginCapabilities.ANDROID,
            ),
        ).also { client ->
            client.onDeviceBindingsChanged = { saved ->
                traced("riffet.start.bindings") { RiffetDevice.retainBindings(saved) }
            }
        }
    }
    val currentOrigin: String? get() = _installed.value?.origin

    fun isCurrentStore(store: SessionStore): Boolean = currentStore === store
    val notifier: RiffetNotifier by lazy { RiffetNotifier(appContext) }
    private val features get() = NativeFeatures.shared

    private val imageFiles = riffet.ui.app.ImageFileBinding
    private val _installed = MutableStateFlow<InstalledWorkbench?>(null)
    internal val installed = _installed.asStateFlow()
    val currentStore: SessionStore? get() = _installed.value?.store
    val plugins: PluginHub? get() = _installed.value?.plugins
    internal fun isReading(store: SessionStore, id: String): Boolean =
        foreground && _installed.value?.let { it.store === store && it.reading(id) } == true

    internal fun canNotify(store: SessionStore, id: String): Boolean =
        isCurrentStore(store) && !store.unauthenticated.value && !isReading(store, id)

    /** True until the stored pairing has been read; the unpaired screen must not flash before it. */
    private val _restoring = MutableStateFlow(true)
    val restoring: StateFlow<Boolean> = _restoring.asStateFlow()

    /** What the keep-alive notification says; see [LiveStatus]. */
    private val _live = MutableStateFlow(LiveStatus.IDLE)
    val live: StateFlow<LiveStatus> = _live.asStateFlow()

    /** Whether any server is saved on this device; read with the restore, so the first frame already knows. */
    var hasSavedPairing = true
        private set

    private var restoreStarted = false
    private var keepAlive = false
    private var foreground = false
    /** [foreground] as a flow for host metrics and poll wake-ups. */
    private val inFront = MutableStateFlow(false)
    private val tierController = ExecutionTierController(scope, graceMillis = STOP_GRACE_MILLIS, initialForeground = false)
    val executionTier: StateFlow<ExecutionTier> = tierController.tier
    private var serviceRequested = false
    private var pendingStop: Job? = null

    private val discovery by lazy { createServerDiscovery() }

    /** Asks the poll loop for a read now instead of at the end of its interval; one sent mid-read is kept. */
    private val pokes = Channel<Unit>(Channel.CONFLATED)

    /** The installed store's device copy, closed when a new pairing replaces it. */
    private var cacheFinalizer: Job? = null

    /** When each mid-turn conversation was first seen mid-turn; the progress clock starts there. */
    private val activeSince = mutableMapOf<String, Long>()

    /** The default network is gone; a failed read then says nothing about the app being cut off. */
    private var networkLost = false
    private var activeNetwork: Network? = null
    private var networkBlocked = false
    private var networkChangedWhileAway = false
    private var probesPaused = false

    internal val networkAvailable: Boolean get() = !networkLost && !networkBlocked

    /** Address probes and discovery pause when dormant, network-blocked, or backgrounded without keep-alive. */
    private fun updateProbes(store: SessionStore? = currentStore, returning: Boolean = false) {
        if (store == null) return
        val pause = networkBlocked || !executionTier.value.allowControlPlane || (!foreground && !keepAlive)
        // Repeated resumed() calls would restart the offline settle window.
        if (pause == probesPaused && !returning) return
        probesPaused = pause
        if (pause) store.reachability.paused() else store.reachability.resumed()
    }

    /**
     * Evidence, gathered while in the background with the keep-alive service up, that the system
     * cut this app off: Android reported its network blocked, or reads failed with a network up.
     * Judged on the way back ([onForeground]); see [KeepAliveNotice].
     */
    private var blockedInBackground = false
    private var backgroundFailures = 0

    /** Failures alone are confirmed by a read that succeeds once in front: the server was up. */
    private var cutOffPending = false

    /** Shortcuts the launcher's rate limit refused; published again on the next [onForeground]. */
    private var pendingShortcuts: Pair<List<RiffetShortcuts.Entry>, String>? = null

    fun initialize(context: Context) {
        appContext = context.applicationContext
        traced("riffet.start.device") { RiffetDevice.initialize(appContext) }
        traced("riffet.start.netcap") {
            riffet.netcap.NetworkChannels.install(appContext)
            riffet.shared.RiffetNetworkProxy.install { host ->
                riffet.netcap.NetworkChannels.proxyFor(host)?.let { cfg ->
                    java.net.Proxy(
                        java.net.Proxy.Type.HTTP,
                        java.net.InetSocketAddress(cfg.host, cfg.port),
                    )
                }
            }
            riffet.netcap.NetworkChannels.onProxyChanged {
                riffet.shared.RiffetNetworkProxy.evictIdleConnections()
            }
        }
        scope.launch(Dispatchers.IO) {
            AppLog.log("app", "start version=${BuildConfig.VERSION_NAME} android=${android.os.Build.VERSION.SDK_INT} device=${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}")
            watchNetwork()
            CrashLog.recordPreviousExits(appContext)
        }
    }

    private var observing = false

    /** Main only. Start exactly once, either for the first installation or for a
     * foreground service which may need to stop even if restoration fails. */
    @OptIn(ExperimentalCoroutinesApi::class)
    internal fun observe() {
        if (observing) return
        observing = true
        scope.launch {
            _installed.map { it?.store }
                .flatMapLatest { store ->
                    if (store == null) {
                        flowOf(null to false)
                    } else {
                        // A rejected token ends the keep-alive: nothing it could receive would be authorised.
                        // Keep-alive runs only while a conversation is mid-turn (with 后台跟进 enabled) or
                        // agents may call this device (docs/DEVICES.md §3); an idle foreground stream does
                        // not hold an ongoing foreground service.
                        combine(activeSessions(store), store.unauthenticated, DeviceControl.allowed) { active, signedOut, device ->
                            store to (!signedOut && (active.isNotEmpty() || device))
                        }
                    }
                }
                .distinctUntilChanged()
                .collect { (owner, active) ->
                    if (currentStore !== owner) return@collect
                    AppLog.log("app", "keepAlive=$active")
                    keepAlive = active
                    tierController.setBackgroundWatch(active)
                    updateProbes()
                    syncKeepAlive()
                }
        }
        scope.launch {
            executionTier.drop(1).distinctUntilChanged().collect { tier ->
                AppLog.log("app", "tier=$tier")
                when (tier) {
                    ExecutionTier.BG_WATCH, ExecutionTier.BG_DORMANT -> {
                        // Control-plane / data-plane split: pause full session streams in both BG_WATCH
                        // and BG_DORMANT, trim rebuildable caches, and evict idle HTTP sockets.
                        currentStore?.pause()
                        riffet.ui.platform.CacheRegistry.clear()
                        riffet.shared.RiffetNetworkProxy.evictIdleConnections()
                        updateProbes()
                    }
                    ExecutionTier.FOREGROUND, ExecutionTier.BG_GRACE -> updateProbes()
                }
            }
        }
        scope.launch {
            // There is no file cache, poller or metrics destination before the first
            // installation. These observers stay process-wide across later switches.
            _installed.first { it != null }
            riffet.ui.platform.CacheRegistry.register(riffet.ui.platform.RegisteredCache(
                "files", riffet.contracts.CLIENT_WORK_BUDGET_FILE_CACHE_BYTES,
                { installed.value?.fileCache?.sizeBytes ?: 0L },
                { installed.value?.fileCache?.clear() },
            ))
            MetricsReporter.run(scope, inFront) { connection.apiOrNull() }
            RiffetSyncService.active.collect { pokes.trySend(Unit) }
        }
    }

    /**
     * A default network that comes back after being lost redials a stream that died with it and
     * reads the list now, instead of waiting out the transport's or the poll's backoff.
     */
    private fun watchNetwork() {
        val connectivity = appContext.getSystemService(ConnectivityManager::class.java) ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onLost(network: Network) {
                scope.launch {
                    // Seamless hand-offs (Wi-Fi <-> 5G) report the new network before tearing down the old one.
                    if (activeNetwork != null && activeNetwork != network) return@launch
                    activeNetwork = null
                    networkLost = true
                    clearLocalDnsCache()
                    currentStore?.reachability?.network(available = false)
                }
            }

            override fun onAvailable(network: Network) {
                scope.launch {
                    val previous = activeNetwork
                    val restored = networkLost || (previous != null && previous != network)
                    activeNetwork = network
                    networkLost = false
                    networkBlocked = false
                    if (restored) clearLocalDnsCache()
                    updateProbes()
                    if (!restored) return@launch
                    AppLog.log("app", "network restored")
                    currentStore?.reachability?.network(available = true)
                    if (foreground) currentStore?.wake(networkChanged = true)
                    else networkChangedWhileAway = true
                    if (executionTier.value.allowControlPlane) {
                        pokes.trySend(Unit)
                        RiffetDevice.kick()
                    }
                }
            }

            // Android 10+: the network is up but this app may not use it (Doze, a background
            // restriction, a maker's power manager that goes through the platform).
            override fun onBlockedStatusChanged(network: Network, blocked: Boolean) {
                scope.launch {
                    AppLog.log("app", "network blocked=$blocked foreground=$foreground keepAlive=$keepAlive")
                    if (activeNetwork != null && activeNetwork != network) return@launch
                    if (blocked) {
                        networkBlocked = true
                        if (!foreground && keepAlive) blockedInBackground = true
                        // The system holds this app back (Doze); the network is there, so this is a pause, not 无网络.
                        updateProbes()
                    } else if (networkBlocked) {
                        networkBlocked = false
                        updateProbes()
                        if (foreground) currentStore?.wake()
                        if (executionTier.value.allowControlPlane) {
                            pokes.trySend(Unit)
                            RiffetDevice.kick()
                        }
                    }
                }
            }
        }
        try {
            connectivity.registerDefaultNetworkCallback(callback)
        } catch (failure: RuntimeException) {
            // Too many callbacks or a missing permission: the poll's own backoff still recovers.
            AppLog.log("app", "network callback unavailable ${failure::class.simpleName}: ${failure.message}")
        }
    }

    /** Polls, notifies and describes progress for one store, for as long as it is installed. */
    private suspend fun watch(installed: InstalledWorkbench) = coroutineScope {
        val store = installed.store
        val marks = installed.marks
        // Unlink closes a visit, not the user's saved draft. Observe even between Activities.
        launch {
            store.unlinkedSession.collect { id ->
                if (isCurrentStore(store) && navigation.session?.id == id && store.selected.value == null) navigation.close()
            }
        }
        val origin = installed.origin ?: return@coroutineScope
        // The server answered again: the list and the device streams catch up now (the store redials its own).
        launch {
            store.reachability.recovered.collect {
                if (!isCurrentStore(store)) return@collect
                pokes.trySend(Unit)
                RiffetDevice.kick()
            }
        }
        // The approvals on screen (a detail, or the list that holds them) are not announced again.
        RiffetDevice.viewingApprovals = { foreground && navigation.viewingApprovals }
        installed.api.let { api ->
            launch {
                RiffetDevice.watch(
                    store,
                    api,
                    origin,
                    marks,
                    executionTier,
                    { foreground || keepAlive && RiffetSyncService.active.value },
                ) { id -> isReading(store, id) }
            }
        }
        launch {
            store.activity.collect { activity ->
                if (!isCurrentStore(store)) return@collect
                notifier.resolve(activity.sessions, origin)
                if (!features.isOn(NativeFeature.ALERTS)) return@collect
                for (alert in activity.alerts) {
                    if (!canNotify(store, alert.session.id)) continue
                    notifier.alert(this, store, alert, origin)
                }
            }
        }
        installed.tempo.submit(Tempo.Task.SHORTCUTS) {
            // Register the continuing observer in the installation, not the frame callback.
            installed.scope.launch { observeShortcuts(installed, origin) }
        }
        launch {
            combine(
                activeSessions(store),
                store.selected,
                // Every streamed frame emits a timeline; the step is read off the main thread.
                combine(store.timeline, AppLanguages.changes) { timeline, language -> language to currentStep(timeline) }
                    .distinctUntilChanged().flowOn(Dispatchers.Default),
                store.connection,
            ) { active, selected, step, connection ->
                if (isCurrentStore(store)) describe(active, selected, step.second, connection) else null
            }.collect { if (it != null && isCurrentStore(store)) _live.value = it }
        }
        // Until the server rejects the token; then only a new pairing (a new store) polls again.
        var failures = 0
        while (isCurrentStore(store) && !store.unauthenticated.value) {
            val visible = foreground
            val activeWatch = keepAlive && RiffetSyncService.active.value
            if (!visible && !activeWatch) {
                // Dormant or background without an active keep-alive FGS: suspend with zero timer
                // wakeups until foregrounding, keep-alive FGS activation, or sign-out.
                merge(
                    inFront.filter { it },
                    executionTier.filter { it == ExecutionTier.FOREGROUND || (it == ExecutionTier.BG_WATCH && RiffetSyncService.active.value) },
                    RiffetSyncService.active.filter { it && keepAlive },
                    store.unauthenticated.filter { it },
                ).first()
                continue
            }
            failures = try {
                // A failure is reported to the store's reachability, which looks for the server's address.
                store.pollSessions()
                if (!isCurrentStore(store)) return@coroutineScope
                if (visible && cutOffPending) reportCutOff("reads failed in background")
                0
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (!isCurrentStore(store)) return@coroutineScope
                // Unreachable for now; the next read tries again, later each time it fails.
                AppLog.log("app", "poll failed ${error::class.simpleName}: ${error.message}")
                if (!visible && keepAlive && !networkLost) backgroundFailures++
                if (visible) cutOffPending = false
                failures + 1
            }
            try {
                marks.poll()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                AppLog.log("app", "marks poll failed ${error::class.simpleName}: ${error.message}")
            }
            val busy = features.isOn(NativeFeature.BACKGROUND_WATCH) &&
                store.listPresentation.value.activeSessions.isNotEmpty()
            val interval = when {
                // Slower while the open stream already covers the list; see `ListPolling`.
                visible -> ListPolling.foregroundDelay(store, failures)
                busy -> ListPolling.backoff(ACTIVE_POLL_MILLIS, failures)
                else -> ListPolling.backoff(QUIET_POLL_MILLIS, failures)
            }
            withTimeoutOrNull(interval) { pokes.receive() }
        }
        AppLog.log("app", "polling stopped: device token rejected")
    }

    /**
     * The conversations mid-turn that the host follows in the background: none while 后台跟进 is
     * off, and then the process stays up only for an open stream, as it did before.
     */
    private fun activeSessions(store: SessionStore): Flow<List<Session>> =
        combine(store.listPresentation, snapshotFlow { features.isOn(NativeFeature.BACKGROUND_WATCH) }) { prepared, watching ->
            if (watching) prepared.activeSessions else emptyList()
        }.distinctUntilChanged()

    private fun describe(active: List<Session>, selected: Session?, step: String?, connection: RiffetConnectionState): LiveStatus {
        val now = System.currentTimeMillis()
        activeSince.keys.retainAll(active.map { it.id }.toSet())
        active.forEach { activeSince.getOrPut(it.id) { now } }
        val waiting = active.filter { it.state == SessionState.WAITING }
        val running = active - waiting.toSet()
        val others = { count: Int ->
            if (count > 0) " " + hostText(riffet.shared.R.string.host_live_others, count) else ""
        }
        return when {
            waiting.isNotEmpty() -> {
                val first = waiting.first()
                LiveStatus(first.shownTitle, hostText(riffet.shared.R.string.host_live_waiting) + others(active.size - 1), null, running = false, sessionId = first.id)
            }
            running.isNotEmpty() -> {
                val primary = running.firstOrNull { it.id == selected?.id } ?: running.first()
                val doing = (if (primary.id == selected?.id) step else null) ?: hostText(riffet.shared.R.string.host_live_running)
                LiveStatus(primary.shownTitle, doing + others(active.size - 1), activeSince[primary.id], running = true, sessionId = primary.id)
            }
            else -> LiveStatus(
                title = selected?.shownTitle ?: "Riffet",
                text = when (connection) {
                    RiffetConnectionState.Reconnecting -> hostText(riffet.shared.R.string.host_live_reconnecting)
                    is RiffetConnectionState.Failed -> hostText(riffet.shared.R.string.host_live_disconnected)
                    else -> hostText(riffet.shared.R.string.host_live_connected)
                },
                since = null,
                running = false,
                sessionId = selected?.id,
            )
        }
    }

    /** A host-layer string; empty before [initialize] has run, when no notification can be shown yet. */
    internal fun hostText(id: Int, vararg args: Any): String =
        if (::appContext.isInitialized) AppLanguages.localize(appContext).getString(id, *args) else ""

    /**
     * Restores the paired connection once per process. [serverUrl] is the adb override (see
     * [RiffetActivity]); it replaces whatever is connected, so it is honoured on every launch.
     */
    fun start(serverUrl: String?, openingWindow: Boolean = false) {
        val override = serverUrl?.takeIf { it.isNotBlank() }
        if (restoreStarted && override == null) return
        restoreStarted = true
        // Dispatch the local reads before the first traversal starts.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            val cookie = coroutineContext[Job].hashCode()
            riffet.ui.state.traceAsyncBegin("riffet.tempo.RESTORE", cookie)
            // Only an Activity cold start may prepare this entry cache. The worker reads
            // these captured inputs. Store and foreground state stay on Main.
            val prefetch = openingWindow && currentStore == null && override == null
            val previousWrites = if (prefetch) cacheFinalizer else null
            var candidate: Pair<String, ListCache>? = null
            try {
                // Build the process-wide HTTP client and read the legacy preferences off the UI
                // thread. Pairing changes, device callbacks and store installation stay on Main.
                val client = connection
                val api = client.restoreAndroid(override, onSelected = { selected ->
                    if (prefetch) {
                        val cache = ListCache(createLocalFiles(), selected, previousWrites = previousWrites)
                        candidate = selected to cache
                        cache.prime(this)
                    }
                }) {
                    riffet.ui.state.traceAsyncBegin("riffet.start.legacy", cookie)
                    try {
                        val legacyServer = tokens.loadServer()
                        val legacyOrigin = tokens.loadOrigin() ?: legacyServer?.let(::serverOrigin)
                        migrateLegacyOutbox(legacyServer?.takeIf { serverOrigin(it) == legacyOrigin })
                    } finally {
                        riffet.ui.state.traceAsyncEnd("riffet.start.legacy", cookie)
                    }
                }
                // Restoring an active pairing already read and decrypted the entire store.
                // A missing active origin can still leave other servers to choose from.
                hasSavedPairing = api != null || client.pairedServers().isNotEmpty()
                if (api != null && client.apiOrNull() === api && (override != null || currentStore == null)) {
                    val primed = candidate?.takeIf { (selected, _) ->
                        foreground && currentStore == null && cacheFinalizer === previousWrites && selected == api.baseUrl
                    }?.second
                    traced("riffet.start.install") { install(api, primed) }
                    if (primed != null) candidate = null
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                // An unreadable credential leaves the device unpaired for this launch, not crashing on every one.
                AppLog.log("app", "restore failed ${failure::class.simpleName}: ${failure.message}")
            } finally {
                candidate?.second?.discardPrime()
                riffet.ui.state.traceAsyncEnd("riffet.tempo.RESTORE", cookie)
                _restoring.value = false
            }
        }
    }

    /** The paired store, restoring it first when a notification press is what started the process. */
    suspend fun awaitStore(): SessionStore? {
        currentStore?.let { return it }
        start(null)
        _restoring.first { !it }
        return currentStore
    }

    /** Work that must outlive its caller, e.g. a notification press. */
    fun launch(block: suspend CoroutineScope.() -> Unit): Job = scope.launch(block = block)

    /**
     * A fresh store over [api], replacing the previous one and everything it was subscribed to. Its
     * device copy is the one kept for [api]'s server, so re-pairing the same Mac keeps it.
     */
    fun install(api: RiffetApi) = install(api, null)

    private fun install(api: RiffetApi, primed: ListCache?) {
        observe()
        val replacing = currentStore != null
        releaseStore()
        if (replacing) navigation.resetForServer(skipRestore = true)
        val child = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        AppLog.log("app", "store installed for ${api.baseUrl}")
        val retiring = cacheFinalizer
        val next = TimelineCache(createLocalFiles(), api.baseUrl, index = createTranscriptIndex(api.baseUrl), previousWrites = retiring)
        val tempo = Tempo(child, foreground)
        val store = SessionStore(
            backgroundWork = tempo.work,
            deferIndexRepair = { repair -> tempo.submit(Tempo.Task.INDEX_REPAIR, run = repair) },
            api = api,
            scope = child,
            timelineCache = next,
            listCache = primed ?: ListCache(createLocalFiles(), api.baseUrl, previousWrites = retiring),
            // Every known address at once, then the ones mDNS finds on this network.
            probe = { connection.reach { discovery.discover().flatMap { server -> server.hosts.map { "http://$it:${server.port}" } } } },
        )
        if (networkLost) store.reachability.network(available = false)
        probesPaused = false
        updateProbes(store)
        RiffetDevice.installed(api)
        val installed = InstalledWorkbench(api, store, child, next, tempo) { id ->
            if (isCurrentStore(store)) currentOrigin?.let { notifier.cancel(id, it) }
        }
        imageFiles.install(installed)
        _installed.value = installed
        // Polling and its children retire with this installation. Only wait on the
        // predecessor captured above: a later finalizer will join this very scope.
        child.launch(Dispatchers.Main) {
            retiring?.join()
            if (isCurrentStore(store)) watch(installed)
        }
    }

    fun uninstall() {
        RiffetDevice.uninstalled()
        releaseStore()
        navigation.resetForServer()
        pendingShortcuts = null
        RiffetShortcuts.clear(appContext)
    }

    private suspend fun observeShortcuts(installed: InstalledWorkbench, origin: String) {
        val store = installed.store
        store.list
            .filter { it.loaded || it.sessions.isNotEmpty() }
            .map { list ->
                installed.tempo.work.run(BackgroundWork.Slice.SHORTCUT_UPDATE) {
                    RiffetShortcuts.recent(list.sessions)
                }
            }
            .distinctUntilChanged()
            .collect { entries ->
                installed.tempo.work.checkpoint()
                if (!isCurrentStore(store)) return@collect
                pendingShortcuts = entries to origin
                publishShortcuts()
            }
    }

    private fun publishShortcuts() {
        val (entries, origin) = pendingShortcuts ?: return
        if (RiffetShortcuts.publish(appContext, entries, origin)) pendingShortcuts = null
    }

    private fun reportCutOff(reason: String) {
        cutOffPending = false
        AppLog.log("app", "background cut-off: $reason")
        KeepAliveNotice.cutOffAt = System.currentTimeMillis()
    }

    private fun releaseStore() {
        val previous = _installed.value ?: return
        imageFiles.release(previous)
        _installed.value = null
        pendingShortcuts = null
        val finalWrite = previous.store.captureFinalFlush()
        previous.store.clear()
        previous.scope.cancel()
        previous.origin?.let { riffet.shared.DownloadCenter.shared.cancelFor(it) }
        previous.fileCache.clear()
        riffet.ui.platform.CacheRegistry.clear()
        _live.value = LiveStatus.IDLE
        activeSince.clear()
        val previousFinalizer = cacheFinalizer
        cacheFinalizer = scope.launch {
            previousFinalizer?.join()
            previous.scope.coroutineContext[Job]?.join()
            try { finalWrite() } finally { previous.cache.close() }
        }
    }

    /** The app came to the front: redial a stream that died while it was away, and catch up on the list. */
    fun onForeground() {
        AppLog.log("app", "foreground")
        foreground = true
        tierController.setForeground(true)
        updateProbes(returning = true)
        inFront.value = true
        // The first installation will see inFront and launch its own polling pass.
        if (!observing) {
            if (DeviceControl.allowed.value) RiffetDevice.platform.refresh()
            return
        }
        installed.value?.tempo?.work?.foreground = true
        when {
            blockedInBackground -> reportCutOff("network blocked in background")
            backgroundFailures >= CUT_OFF_FAILURES -> cutOffPending = true
        }
        blockedInBackground = false
        backgroundFailures = 0
        publishShortcuts()
        val networkChanged = networkChangedWhileAway
        networkChangedWhileAway = false
        currentStore?.wake(networkChanged = networkChanged)
        pokes.trySend(Unit)
        // A permission changed in system settings while away reaches the server's copy here.
        RiffetDevice.platform.refresh()
        RiffetDevice.kick()
        RiffetDevice.restoreLeases()
        syncKeepAlive()
    }

    /** The app left the front: the open transcript goes to the device now, in case the process does not come back. */
    fun onBackground() {
        AppLog.log("app", "background")
        foreground = false
        tierController.setForeground(false)
        inFront.value = false
        updateProbes()
        installed.value?.tempo?.work?.foreground = false
        currentStore?.flush()
    }

    /**
     * Runs [RiffetSyncService] while a conversation is mid-turn (with 后台跟进 enabled) or agents
     * may call this device.
     * Starting it is only allowed while the app is in front, so a refusal is ignored here and
     * retried by the next [onForeground].
     */
    private fun syncKeepAlive() {
        if (!::appContext.isInitialized) return
        val intent = Intent(appContext, RiffetSyncService::class.java)
        if (keepAlive) {
            pendingStop?.cancel()
            pendingStop = null
            serviceRequested = true
            RiffetSyncService.requestStart(appContext)
        } else if (pendingStop == null && (serviceRequested || RiffetSyncService.active.value)) {
            // A turn that just ended still posts its alert, which reads the reply first; a frozen
            // process would lose it, so the service outlives the last active turn briefly.
            pendingStop = scope.launch {
                delay(STOP_GRACE_MILLIS)
                pendingStop = null
                if (!keepAlive) {
                    serviceRequested = false
                    appContext.stopService(intent)
                }
            }
        }
    }

    /** How long the service stays after nothing is left to keep; see [syncKeepAlive]. */
    private const val STOP_GRACE_MILLIS = 15_000L

    /** Background reads that must fail, with a network up, before a return checks for a cut-off. */
    private const val CUT_OFF_FAILURES = 2

    /** In the background while a conversation is mid-turn: soon enough that a finish is news. */
    private const val ACTIVE_POLL_MILLIS = 10_000L

    /** In the background with only an idle stream open: it still notices a turn started elsewhere. */
    private const val QUIET_POLL_MILLIS = LIST_POLL_MS_BACKGROUND.toLong()
}

/**
 * What the keep-alive notification shows: the conversation it is about, what it is doing, and since
 * when ([since] drives the notification's running clock while [running]).
 */
data class LiveStatus(
    val title: String,
    val text: String,
    val since: Long?,
    val running: Boolean,
    val sessionId: String?,
) {
    companion object {
        val IDLE: LiveStatus
            get() = LiveStatus("Riffet", RiffetHost.hostText(riffet.shared.R.string.host_live_connected), null, running = false, sessionId = null)
    }
}
