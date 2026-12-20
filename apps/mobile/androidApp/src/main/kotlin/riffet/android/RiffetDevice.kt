package riffet.android

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import riffet.contracts.DeviceReport
import riffet.shared.AppLog
import riffet.shared.DeviceAccessibility
import riffet.shared.DeviceCallJournal
import riffet.shared.DeviceChannel
import riffet.shared.DeviceControl
import riffet.shared.DeviceMaker
import riffet.shared.DeviceGate
import riffet.shared.DevicePermission
import riffet.shared.DevicePlatform
import riffet.shared.DevicePlatformState
import riffet.shared.PluginApproval
import riffet.shared.RiffetAndroid
import riffet.shared.RiffetApi
import riffet.shared.createAppPreferences
import riffet.shared.createDeviceTokenStore
import riffet.shared.activeDeviceBinding
import riffet.shared.reportDevice
import riffet.shared.tokenFor
import riffet.ui.plugins.PluginApprovalIntentExtras
import riffet.ui.plugins.PluginHub
import riffet.ui.state.ExecutionTier
import riffet.ui.state.ListsFeed
import riffet.ui.state.SessionMarks
import riffet.ui.state.SessionStore
import riffet.ui.app.WorkbenchAppearance
import java.io.File

/**
 * This phone as a device (docs/DEVICES.md §3): while 允许 Agent 调用这台设备 is on, the device
 * stream of the paired server is held here (and [RiffetHost] keeps [RiffetSyncService] up for it);
 * every call it brings goes through one [DeviceGate]. The lists stream's `notice` events become
 * notifications whether or not the switch is on.
 */
internal object RiffetDevice {
    private lateinit var context: Context
    private val scope = MainScope()

    val leases by lazy { AndroidLeaseScheduler(context) }
    val appearance = WorkbenchAppearance(::capabilitiesChanged) { api ->
        RiffetAndroid.currentActivity() != null &&
            RiffetHost.connection.apiOrNull() === api &&
            RiffetHost.currentStore?.unauthenticated?.value == false
    }
    private val journal by lazy { DeviceCallJournal(createAppPreferences()) }
    val platform by lazy { AndroidDevicePlatform(context) }

    private var installedApi: RiffetApi? = null
    private var activeBinding: String? = null
    private var channel: DeviceChannel? = null
    private var channelJob: Job? = null
    private var feed: ListsFeed? = null

    /**
     * Set by whichever screen shows the open approvals, true while it is the one in front; a new
     * approval that arrives while it is true does not get a notification, matching how a visible
     * conversation suppresses its own alert ([viewing] in [watch]).
     */
    var viewingApprovals: () -> Boolean = { false }

    fun initialize(context: Context) {
        this.context = context.applicationContext
        DeviceControl.platform = platform
        MobilePluginManager.initialize(this.context)
        Handler(Looper.getMainLooper()).post { platform.observePermissions() }
    }

    fun installed(api: RiffetApi) {
        activeBinding?.let(leases.book::pause)
        activeBinding = null
        installedApi = api
    }

    /**
     * Current server base URL plus the device token bound to that origin for the H.264 relay
     * WebSockets. Resolved per stream start so a rotated/revoked token is picked up; the token is
     * never logged. Null when no authenticated pairing is available.
     */
    suspend fun streamServerConnection(): VirtualStreamRelay.ServerConnection? {
        val api = RiffetHost.connection.apiOrNull() ?: installedApi ?: return null
        val baseUrl = api.baseUrl.trimEnd('/')
        val token = runCatching { createDeviceTokenStore().tokenFor(baseUrl) }.getOrNull()
        if (token.isNullOrEmpty()) return null
        return VirtualStreamRelay.ServerConnection(baseUrl = baseUrl, token = token)
    }

    fun uninstalled() {
        installedApi = null
        activeBinding?.let(::forget)
        activeBinding = null
    }

    private fun forget(key: String) {
        leases.book.forget(key)
        journal.forgetBinding(key)
    }

    /** Forgetting a non-selected server never calls uninstalled(). Re-pairing can also replace
     * the selected credential before the new store is ready. Stop the old channel immediately. */
    fun retainBindings(saved: Set<String>) {
        if (activeBinding?.let { it !in saved } == true) {
            activeBinding = null
            channelJob?.cancel()
        }
        try {
            journal.retainBindings(saved)
            leases.book.retainBindings(saved)
        } catch (failure: RuntimeException) {
            // A platform alarm error cannot roll back a durable credential change. Restore retries cleanup.
            AppLog.log("device", "pairing cleanup failed ${failure::class.simpleName}")
        }
    }

    fun restoreLeases() {
        if (DeviceControl.allowed.value && RiffetHost.currentStore?.unauthenticated?.value == false) {
            activeBinding?.let(leases.book::restore)
        }
    }

    /**
     * For one installed store, until it is replaced: the lists stream runs while [executionTier]
     * allows the control plane, and the device stream runs while the switch is on. [viewing] tells
     * whether the reader is looking at that conversation; [reading] whether list changes may be
     * read now (the app is in front or kept alive).
     */
    suspend fun watch(
        store: SessionStore,
        api: RiffetApi,
        origin: String,
        marks: SessionMarks?,
        executionTier: StateFlow<ExecutionTier>,
        reading: () -> Boolean,
        viewing: (String) -> Boolean,
    ): Unit = coroutineScope {
        // Keep shown notice IDs across dormant/foreground transitions so returning to the app
        // does not re-fire notifications that were already posted for this store.
        val shown = ArrayDeque<String>()
        launch {
            executionTier.map { it.allowControlPlane }.distinctUntilChanged().collectLatest { active ->
                if (active) showNotices(store, api, origin, marks, reading, viewing, shown)
            }
        }
        RiffetHost.plugins?.let { hub -> launch { showApprovalNotifications(hub, store, origin) } }
        val binding = try {
            createDeviceTokenStore().activeDeviceBinding(origin)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            AppLog.log("device", "cannot verify device pairing ${failure::class.simpleName}")
            null
        } ?: return@coroutineScope
        if (!RiffetHost.isCurrentStore(store) || installedApi !== api) return@coroutineScope
        activeBinding = binding
        leases.removeLegacy()
        combine(DeviceControl.allowed, store.unauthenticated) { on, revoked -> on to revoked }.collectLatest { (on, revoked) ->
            if (!RiffetHost.isCurrentStore(store) || installedApi !== api || activeBinding != binding) return@collectLatest
            if (revoked) {
                forget(binding)
                activeBinding = null
                return@collectLatest
            }
            RiffetSyncService.refreshTypes(context)
            if (on) {
                leases.book.restore(binding)
                // Turning the switch off or replacing the store also cancels calls in progress.
                coroutineScope { serve(api, store, binding, this) }
            } else {
                leases.book.clear()
                WirelessAdbBootstrap.stopDaemon()
                reportOff(api)
            }
        }
    }

    private suspend fun serve(api: RiffetApi, store: SessionStore, binding: String, scope: CoroutineScope) {
        // Screen references and pending interaction state belong to this enabled device stream.
        val executor = AndroidDeviceExecutor(context, appearance)
        val current = {
            DeviceControl.allowed.value && !store.unauthenticated.value && RiffetHost.isCurrentStore(store) &&
                installedApi === api && activeBinding == binding
        }
        val gate = DeviceGate(api, executor, journal.forBinding(binding), scope, allowed = current)
        val next = DeviceChannel(
            api, executor, gate, leases.book.forBinding(binding, current), platform = "android", appVersion = appVersion(),
            allowed = current,
            afterReport = { report -> report.installationId?.let(::leaveInstallationId) },
        )
        channel = next
        channelJob = scope.coroutineContext[Job]
        try {
            next.run()
        } finally {
            if (channel === next) {
                channel = null
                channelJob = null
            }
        }
    }

    /**
     * The server's adb reads this file to tell which attached phone is this device. Best effort: the
     * folder is the app's own external files directory, which `adb shell` can read.
     */
    private fun leaveInstallationId(id: String) {
        scope.launch(Dispatchers.IO) {
            runCatching {
                val file = File(context.getExternalFilesDir(null) ?: return@runCatching, INSTALLATION_FILE)
                if (!file.exists() || file.readText() != id) file.writeText(id)
            }
        }
    }

    private suspend fun reportOff(api: RiffetApi) {
        try {
            val id = DeviceControl.installationId
            val executor = AndroidDeviceExecutor(context, appearance)
            api.reportDevice(DeviceReport("android", appVersion(), executor.capabilities(), allowControl = false, installationId = id))
            leaveInstallationId(id)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            AppLog.log("device", "off report failed ${failure::class.simpleName}: ${failure.message}")
        }
    }

    /** One lists stream carries both: list changes go to the store, `notice` events become notifications. */
    private suspend fun showNotices(
        store: SessionStore,
        api: RiffetApi,
        origin: String,
        marks: SessionMarks?,
        reading: () -> Boolean,
        viewing: (String) -> Boolean,
        shown: ArrayDeque<String>,
    ) = coroutineScope {
        val lists = ListsFeed(
            api, store, this, active = reading,
            onMarks = { marks?.poll() },
            onNotice = { notice ->
                RiffetHost.installed.value?.takeIf { it.store === store }?.inbox?.onNotice(notice)
                if (notice.id !in shown) {
                    shown.addLast(notice.id)
                    if (shown.size > 50) shown.removeFirst()
                    if (RiffetHost.isCurrentStore(store) && !viewing(notice.sessionId)) {
                        val title = store.list.value.sessions.firstOrNull { it.id == notice.sessionId }?.shownTitle
                        RiffetHost.notifier.agentMessage("notice-${notice.id}", notice.sessionId, notice.title, notice.body, title, origin)
                    }
                }
            },
            onInbox = {
                RiffetHost.installed.value?.takeIf { it.store === store }?.inbox?.onStreamEvent()
            },
            onPluginEvent = { serverId, event -> RiffetHost.plugins?.onListsEvent(serverId, event) },
            onPeerRemoved = { serverId ->
                RiffetHost.installed.value?.takeIf { it.store === store }?.let {
                    it.plugins.forget(serverId)
                    it.fileCache.forget(serverId)
                    riffet.shared.DownloadCenter.shared.cancelFor(origin, serverId)
                }
            },
        )
        feed = lists
        try {
            lists.run()
        } finally {
            if (feed === lists) feed = null
        }
    }

    /**
     * One notification per newly opened plugin approval of the entry server and every linked peer it knows
     * (docs/design/plugin-clients.md §7: `/api/plugin-approvals` is `serve` over links, no longer `deny`),
     * mirroring [showNotices]' `notice` handling: the first read after installing never notifies (those
     * approvals were already open before this watch started), one already notified does not repeat, and one
     * that leaves the aggregate — decided elsewhere, or simply timed out — has its notification cancelled.
     * [hub.allApprovals][PluginHub.allApprovals] only ever holds a server this function has asked to load, so
     * it keeps every known peer's [riffet.ui.plugins.PluginApprovalStore] loaded for as long as it is linked.
     */
    private suspend fun showApprovalNotifications(hub: PluginHub, store: SessionStore, origin: String): Unit = coroutineScope {
        hub.server().approvals.ensureLoaded()
        // The servers watched: the entry server and every compatible linked peer.
        val watched = MutableStateFlow(setOf(""))
        launch {
            store.list
                .map { state -> state.servers.filter { it.self != true && it.outbound && it.compatible }.map { it.id }.toSet() }
                .distinctUntilChanged()
                .collect { peerIds ->
                    for (id in peerIds) hub.server(id).approvals.ensureLoaded()
                    watched.value = peerIds + ""
                }
        }
        // A server's first loaded list is what was already waiting before this process watched it: those are
        // recorded as seen, not announced, so a restart or a newly linked peer doesn't post every open approval.
        val baselined = mutableSetOf<String>()
        val seen = mutableSetOf<String>()
        val posted = mutableSetOf<String>()
        combine(hub.allApprovals, watched) { entries, servers -> entries to servers }.collectLatest { (entries, servers) ->
            val ids = entries.mapTo(mutableSetOf()) { composite(it.serverId, it.approval.key) }
            for (server in servers) {
                if (server in baselined || !hub.server(server).approvals.state.value.loaded) continue
                baselined += server
                entries.filter { it.serverId == server }.forEach { seen += composite(it.serverId, it.approval.key) }
            }
            for (entry in entries) {
                val id = composite(entry.serverId, entry.approval.key)
                if (entry.serverId !in baselined || id in seen) continue
                seen += id
                if (!viewingApprovals()) {
                    posted += id
                    postApprovalNotification(origin, entry.serverId, entry.approval)
                }
            }
            for (id in posted.toList()) {
                if (id !in ids) {
                    posted -= id
                    cancelApprovalNotification(origin, id)
                }
            }
            seen.retainAll(ids)
        }
    }

    /** [ServerApproval.serverId] and [PluginApproval.key] together: two servers never collide on one tag or one "already posted" entry. */
    private fun composite(serverId: String, key: String): String = "$serverId/$key"

    /** `title` = the approval's title, `text` = the plugin's name; tapping opens it (see [PluginApprovalIntentExtras]). */
    private fun postApprovalNotification(origin: String, serverId: String, approval: PluginApproval) {
        val manager = context.getSystemService(NotificationManager::class.java)
        // Ensures `riffet.agent`'s channel exists without duplicating its creation here.
        RiffetHost.notifier
        val intent = Intent(context, RiffetActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .setData(Uri.parse("riffet://plugin-approval/$origin/$serverId/${approval.pluginId}/${approval.id}"))
            .putExtra(PluginApprovalIntentExtras.ORIGIN, origin)
            .putExtra(PluginApprovalIntentExtras.SERVER_ID, serverId)
            .putExtra(PluginApprovalIntentExtras.PLUGIN_ID, approval.pluginId)
            .putExtra(PluginApprovalIntentExtras.APPROVAL_ID, approval.id)
        val tag = approvalNotificationTag(origin, serverId, approval.key)
        val pending = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = Notification.Builder(context, CHANNEL_AGENT)
            .setSmallIcon(riffet.shared.R.drawable.ic_stat_riffet)
            .setContentTitle(approval.title)
            .setContentText(approval.pluginLabel())
            .setContentIntent(pending)
            .setCategory(Notification.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
        manager.notify(tag, APPROVAL_NOTIFICATION_ID, builder.build())
    }

    private fun cancelApprovalNotification(origin: String, id: String) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val (serverId, key) = id.split("/", limit = 2)
        manager.cancel(approvalNotificationTag(origin, serverId, key), APPROVAL_NOTIFICATION_ID)
    }

    private fun approvalNotificationTag(origin: String, serverId: String, key: String): String = "$origin/approval/$serverId/$key"

    /** The network came back or the app came to the front: redial now. */
    fun kick() {
        channel?.kick()
        feed?.kick()
        // The lists stream replays nothing on reconnect, so a plugin's approvals, directory and
        // roster (last read before the gap) are read again explicitly.
        RiffetHost.plugins?.refreshAll()
        RiffetHost.installed.value?.inbox?.refresh()
    }

    /** A permission or the switch changed: the server's copy of the capabilities follows. */
    fun capabilitiesChanged() {
        if (Looper.myLooper() == Looper.getMainLooper() && channel == null) return
        scope.launch { channel?.reportIfChanged() }
    }

    /** The accessibility service connected or went away: the settings page and the report follow. */
    fun accessibilityChanged() {
        if (!::context.isInitialized) return
        MobilePluginManager.syncServiceState()
        scope.launch {
            platform.refresh()
            channel?.reportIfChanged()
        }
    }

    /** Called only after checking the persisted pairing and the local switch. */
    fun wake(context: Context) {
        if (!RiffetSyncService.requestStart(context)) return
        RiffetHost.start(null)
        kick()
    }

    private const val INSTALLATION_FILE = "riffet-installation-id"

    /** [RiffetNotifier]'s own channel id; its high-importance channel is already created there. */
    private const val CHANNEL_AGENT = "riffet.agent"
    private const val APPROVAL_NOTIFICATION_ID = 14

    private fun appVersion(): String =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "0"
}

/** The settings page's view of the capabilities, and the system dialogs that grant them. */
internal class AndroidDevicePlatform(private val context: Context) : DevicePlatform {
    private val preferences by lazy { createAppPreferences() }
    // Register the observer immediately. The settings snapshot needs system queries only
    // after a reader, the device channel or an active service actually needs it.
    private val permissions = lazy {
        observePermissions()
        MutableStateFlow(read())
    }
    override val state: StateFlow<DevicePlatformState> by lazy { permissions.value.asStateFlow() }

    private fun read() = DevicePlatformState(
        capabilities = DeviceCapabilities.states(context),
        exactAlarms = RiffetDevice.leases.exact(),
        accessibility = DeviceAccessibility(AccessibilityControl.state(context), AccessibilityControl.canWriteSecure(context)),
        mobilePlugins = MobilePluginManager.statuses(),
        reflexRules = MobilePluginManager.reflexRuleItems(),
        floatingCapsuleEnabled = MobilePluginManager.isCapsuleEnabled(),
        notificationListenerGranted = RiffetNotificationListenerService.isPermissionGranted(context),
        wirelessT2 = WirelessAdbBootstrap.uiStatus(),
    )

    override fun startWirelessDiscovery() {
        WirelessAdbBootstrap.startDiscovery(context)
    }

    override fun stopWirelessDiscovery() {
        WirelessAdbBootstrap.stopDiscovery()
    }

    override fun beginWirelessPairing() {
        WirelessAdbBootstrap.beginPairingWatch(context)
        openDeveloperOptions()
    }

    override fun resetWirelessPairing() {
        WirelessAdbBootstrap.resetPairing(context)
    }

    override suspend fun pairWirelessAdb(port: Int, pairingCode: String): String? =
        WirelessAdbBootstrap.pairWithCode(context, port, pairingCode).exceptionOrNull()?.message

    override suspend fun startWirelessT2(port: Int?): String? =
        WirelessAdbBootstrap.bootstrapLocalDaemon(context = context, port = port).exceptionOrNull()?.message

    override fun stopWirelessT2() {
        WirelessAdbBootstrap.stopDaemon()
    }

    override fun openDeveloperOptions() {
        runCatching {
            context.startActivity(
                Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }.onFailure {
            runCatching {
                context.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }
    }

    override fun setMobilePluginEnabled(pluginId: String, enabled: Boolean) {
        MobilePluginManager.setEnabled(pluginId, enabled)
        refresh()
    }

    override fun approveReflexRule(ruleId: String, enabled: Boolean) {
        MobilePluginManager.approveReflexRule(ruleId, enabled)
        refresh()
    }

    override fun deleteReflexRule(ruleId: String) {
        MobilePluginManager.deleteReflexRule(ruleId)
        refresh()
    }

    override fun setFloatingCapsuleEnabled(enabled: Boolean) {
        MobilePluginManager.setCapsuleEnabled(enabled)
        refresh()
    }

    override fun openNotificationListenerSettings() {
        runCatching {
            context.startActivity(
                Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
    }

    fun observePermissions() { observer.value }

    // Register once in process scope, or synchronously before the first snapshot
    // if a service or a settings page gets there first.
    private val observer = lazy {
        riffet.ui.state.traced("riffet.start.observePermissions") {
            // The system page, adb and this app all edit the enabled list; the settings page follows without a focus change.
            context.contentResolver.registerContentObserver(
                Settings.Secure.getUriFor(Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES),
                false,
                object : ContentObserver(Handler(Looper.getMainLooper())) {
                    override fun onChange(selfChange: Boolean) = refresh()
                },
            )
        }
    }

    // `riffet.device` holds the device token too, and is excluded from backups and device transfer.
    override val installationId: String by lazy {
        val prefs = context.getSharedPreferences("riffet.device", Context.MODE_PRIVATE)
        prefs.getString("installation-id", null) ?: DeviceControl.newInstallationId().also { prefs.edit().putString("installation-id", it).apply() }
    }

    override val packageName: String get() = context.packageName

    override val maker: DeviceMaker = Build.MANUFACTURER.lowercase().let { maker ->
        when {
            listOf("oppo", "oneplus", "realme").any { it in maker } -> DeviceMaker.OPPO
            listOf("xiaomi", "redmi", "poco").any { it in maker } -> DeviceMaker.XIAOMI
            else -> DeviceMaker.OTHER
        }
    }

    override suspend fun enableAccessibility(): Boolean = AccessibilityControl.enable(context).also { refresh() }

    override suspend fun restartAccessibility(): Boolean = AccessibilityControl.restart(context).also { refresh() }

    override fun refresh() {
        val first = !permissions.isInitialized()
        if (first && !DeviceControl.allowed.value && !RiffetSyncService.active.value) return
        val current = permissions.value
        if (!first) {
            val next = read()
            if (next == current.value) return
            current.value = next
        }
        RiffetDevice.capabilitiesChanged()
        RiffetSyncService.refreshTypes(context)
    }

    override fun request(permission: DevicePermission) {
        val activity = RiffetAndroid.currentActivity() ?: return
        when (permission) {
            DevicePermission.NOTIFICATIONS ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !DeviceCapabilities.granted(context, Manifest.permission.POST_NOTIFICATIONS)) {
                    ask(activity, Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    activity.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
                }
            DevicePermission.LOCATION -> ask(activity, Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            DevicePermission.CAMERA -> ask(activity, Manifest.permission.CAMERA)
            DevicePermission.EXACT_ALARM -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                open(activity, Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${context.packageName}")))
            }
            // This service's own page where the system has one, else the accessibility list.
            DevicePermission.ACCESSIBILITY -> {
                val component = ComponentName(context, RiffetAccessibilityService::class.java).flattenToString()
                val details = Intent("android.settings.ACCESSIBILITY_DETAILS_SETTINGS").putExtra(Intent.EXTRA_COMPONENT_NAME, component)
                try {
                    activity.startActivity(details)
                } catch (_: RuntimeException) {
                    open(activity, Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                }
            }
            // 允许受限制的设置 is in the app info page's overflow menu.
            DevicePermission.RESTRICTED_SETTINGS -> open(activity, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
        }
    }

    /**
     * The system dialog, unless it was refused for good: Android then answers without showing it,
     * so the app's details page is opened instead. The result is read when the window regains focus.
     */
    private fun ask(activity: Activity, vararg permissions: String) {
        val key = "device.asked.${permissions.first()}"
        val refusedForGood = preferences.string(key) == "true" && permissions.none { activity.shouldShowRequestPermissionRationale(it) }
        if (refusedForGood) {
            open(activity, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
            return
        }
        preferences.setString(key, "true")
        activity.requestPermissions(permissions, REQUEST_CODE)
    }

    private fun open(activity: Activity, intent: Intent) {
        try {
            activity.startActivity(intent)
        } catch (_: RuntimeException) {
            activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
        }
    }

    private companion object {
        const val REQUEST_CODE = 0x5744
    }
}
