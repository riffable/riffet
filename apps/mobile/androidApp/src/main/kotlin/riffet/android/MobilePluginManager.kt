package riffet.android

import android.content.Context
import android.util.Base64
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceFileUpload
import riffet.contracts.DeviceMobilePluginInfo
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.DeviceEventEnvelope
import riffet.mobile.plugin.notifications.NotificationsPlugin
import riffet.mobile.plugin.realtimecanvas.RealtimeCanvasPlugin
import riffet.mobile.plugin.reflex.ReflexPlugin
import riffet.mobile.plugin.screenagent.ScreenAgentPlugin
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.shared.AppLog
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import riffet.shared.LocalReflexRuleItem
import riffet.shared.RiffetApi
import riffet.shared.screenObservationKey
import riffet.shared.uploadDeviceCallFile
import java.time.Instant

/**
 * Host registry and lifecycle manager for all Android mobile plugins (docs/MOBILE-PLUGINS.md §2).
 *
 * Each plugin receives its own permission-enforcing [AndroidMobilePluginHost], shares [HostArbiter]
 * with `ScreenActionGate`, and can only be enabled/approved locally on the device.
 */
internal object MobilePluginManager {
    private const val TAG = "mobile-plugins"
    private const val PREFS_NAME = "riffet_mobile_plugins_registry"

    // capture/input ops stream at 10-15 FPS; their successful calls must not trigger full
    // plugin-status and platform snapshot refreshes. Lifecycle ops (launch/stop/status) still do.
    // text/rotate/action are interactive toolbar operations and share the same fast path.
    // stream_start/stream_stop/list_apps join the fast path so the web panel can toggle the push
    // stream and enumerate launcher apps without a capabilities refresh storm.
    private val HIGH_FREQ_VIRTUAL_SCREEN_OPS = setOf(
        "capture", "tap", "drag", "key", "text", "rotate", "action",
        "stream_start", "stream_stop", "list_apps",
    )

    // summary/intent/status run on a 1.5-3s cadence during active gameplay; skip full
    // capabilities refresh storms while preserving refreshes for start/stop lifecycle transitions.
    private val HIGH_FREQ_REALTIME_CANVAS_OPS = setOf(
        RealtimeCanvasPlugin.OP_SUMMARY,
        RealtimeCanvasPlugin.OP_INTENT,
        RealtimeCanvasPlugin.OP_STATUS,
    )

    private lateinit var appContext: Context
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lifecycleLock = Mutex()

    val screenAgentPlugin = ScreenAgentPlugin { run -> controlledGesture(appContext, run) }
    val realtimeCanvasPlugin = RealtimeCanvasPlugin()
    val reflexPlugin = ReflexPlugin()
    val notificationsPlugin = NotificationsPlugin()
    val virtualScreenPlugin = VirtualScreenPlugin()

    private val plugins: List<MobilePlugin> = listOf(
        screenAgentPlugin,
        realtimeCanvasPlugin,
        reflexPlugin,
        notificationsPlugin,
        virtualScreenPlugin,
    )
    private val byId: Map<String, MobilePlugin> by lazy { plugins.associateBy { it.manifest.id } }
    private val active = mutableSetOf<String>()

    private val _statuses = MutableStateFlow<List<DeviceMobilePluginInfo>>(emptyList())
    val statusesFlow: StateFlow<List<DeviceMobilePluginInfo>> = _statuses.asStateFlow()

    @Volatile
    private var initialized = false

    fun initialize(context: Context) {
        if (initialized) return
        appContext = context.applicationContext
        reflexPlugin.attachStorage(AndroidPluginStorage(appContext, reflexPlugin.manifest.id)) { System.currentTimeMillis() }
        notificationsPlugin.attachStorage(AndroidPluginStorage(appContext, notificationsPlugin.manifest.id))
        virtualScreenPlugin.attachContext(appContext)
        virtualScreenPlugin.attachConnectionProvider { RiffetDevice.streamServerConnection() }
        WirelessAdbBootstrap.initialize(appContext)
        initialized = true
        refreshStatuses()
        syncServiceState()
    }

    fun isCapsuleEnabled(): Boolean = initialized && prefs().getBoolean("capsule.enabled", false)

    fun setCapsuleEnabled(enabled: Boolean) {
        if (!initialized) return
        prefs().edit().putBoolean("capsule.enabled", enabled).apply()
        syncCapsule()
    }

    private fun syncCapsule() {
        val serviceConnected = RiffetAccessibilityService.instance.value != null
        if (serviceConnected && isCapsuleEnabled()) {
            FloatingCapsuleOverlay.show {
                scope.launch { pushCapsuleSnapshot() }
            }
        } else {
            FloatingCapsuleOverlay.hide()
        }
    }

    private suspend fun pushCapsuleSnapshot() {
        val place = RiffetAccessibilityService.currentPlace.value ?: return
        val gate = AndroidSafetyGate(appContext, "riffet.mobile.capsule", { AppScope.AllNonBlocked })
        if (!gate.checkAction(place.packageName, place.activityName).allowed) return
        val push = AndroidEventPushPort(permitted = true)
        push.push(
            DeviceEventEnvelope(
                pluginId = "riffet.mobile.capsule",
                kind = "capsule.snapshot",
                payload = buildJsonObject {
                    put("packageName", place.packageName)
                    place.activityName?.let { put("activityName", it) }
                    put("text", "Captured snapshot on ${place.packageName}/${place.activityName ?: ""}")
                },
                createdAtMs = System.currentTimeMillis(),
            ),
        )
    }

    private fun prefs() = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isEnabled(pluginId: String): Boolean {
        if (!initialized) return false
        val plugin = byId[pluginId] ?: return false
        val key = "enabled.$pluginId"
        return if (prefs().contains(key)) prefs().getBoolean(key, false) else plugin.manifest.defaultEnabled
    }

    /** Local owner toggle for enabling/disabling a mobile plugin. */
    fun setEnabled(pluginId: String, enabled: Boolean) {
        if (!initialized || pluginId !in byId) return
        prefs().edit().putBoolean("enabled.$pluginId", enabled).apply()
        if (!enabled && pluginId == ScreenAgentPlugin.PLUGIN_ID) screenAgentPlugin.revoke()
        if (!enabled && pluginId == RealtimeCanvasPlugin.PLUGIN_ID) realtimeCanvasPlugin.revoke()
        refreshStatuses()
        scope.launch {
            syncLocked()
            RiffetDevice.capabilitiesChanged()
        }
    }

    /** Reconciles active plugins whenever the accessibility service connects/disconnects. */
    fun syncServiceState() {
        if (!initialized) return
        scope.launch {
            syncLocked()
            syncCapsule()
            refreshStatuses()
        }
    }

    private fun refreshRealtimeScope() {
        val allowed = if (isEnabled(RealtimeCanvasPlugin.PLUGIN_ID)) {
            DeviceControl.apps.changes.value.filterValues { it == AppPolicy.ALLOW.wire }.keys
        } else emptySet()
        realtimeCanvasPlugin.setAllowedPackages(allowed)
    }

    private suspend fun syncLocked() = lifecycleLock.withLock {
        refreshRealtimeScope()
        val serviceConnected = RiffetAccessibilityService.instance.value != null
        val notifConnected = RiffetNotificationListenerService.instance != null
        for (plugin in plugins) {
            val id = plugin.manifest.id
            val runtimeReady = when (id) {
                VirtualScreenPlugin.PLUGIN_ID -> true
                NotificationsPlugin.PLUGIN_ID -> notifConnected || serviceConnected
                else -> serviceConnected
            }
            val shouldBeActive = runtimeReady && isEnabled(id)
            // A rapid off/on can revoke the activation before either lifecycle job runs.
            val revokedLive = (plugin is ScreenAgentPlugin && !plugin.isActive) ||
                (plugin is RealtimeCanvasPlugin && !plugin.isActive)
            if (shouldBeActive && (id !in active || revokedLive)) {
                runCatching {
                    val host = AndroidMobilePluginHost(
                        context = appContext,
                        manifest = plugin.manifest,
                        scopeProvider = { plugin.manifest.appScope },
                    )
                    plugin.onActivate(host)
                    active += id
                    AppLog.log(TAG, "activated $id")
                }.onFailure { err ->
                    AppLog.log(TAG, "activate $id failed: ${err.message}")
                }
            } else if (!shouldBeActive && id in active) {
                runCatching {
                    plugin.onDeactivate()
                }.onFailure { err ->
                    AppLog.log(TAG, "deactivate $id failed: ${err.message}")
                }
                active -= id
                AppLog.log(TAG, "deactivated $id")
            }
        }
    }

    fun statuses(): List<DeviceMobilePluginInfo> {
        if (!initialized) return emptyList()
        refreshRealtimeScope()
        return plugins.map { plugin ->
            val m = plugin.manifest
            val scope = m.appScope
            DeviceMobilePluginInfo(
                id = m.id,
                name = m.name,
                version = m.version,
                enabled = isEnabled(m.id),
                permissions = m.permissions.map { it.wire }.sorted(),
                ops = m.ops.sorted(),
                appScope = when (scope) {
                    AppScope.AllNonBlocked -> "all"
                    is AppScope.Allowlist -> "allowlist"
                },
                allowedPackages = (scope as? AppScope.Allowlist)?.packages?.sorted(),
            )
        }
    }

    private fun refreshStatuses() {
        _statuses.value = statuses()
    }

    // ---- On-device owner approval seams (never exposed to remote ops) --------------------------

    fun reflexRuleItems(): List<LocalReflexRuleItem> {
        if (!initialized) return emptyList()
        return reflexPlugin.currentRules().map { r ->
            LocalReflexRuleItem(
                id = r.id,
                name = r.name,
                category = r.category,
                appIds = r.appIds,
                approvedByOwner = r.approvedByOwner,
                enabled = r.enabled,
            )
        }
    }

    fun approveReflexRule(ruleId: String, enabled: Boolean) {
        if (!initialized) return
        scope.launch {
            syncLocked()
            reflexPlugin.approveRule(ruleId, enabled)
            refreshStatuses()
            RiffetDevice.platform.refresh()
            RiffetDevice.capabilitiesChanged()
        }
    }

    fun deleteReflexRule(ruleId: String) {
        if (!initialized) return
        scope.launch {
            syncLocked()
            reflexPlugin.deleteRuleLocal(ruleId)
            refreshStatuses()
            RiffetDevice.platform.refresh()
        }
    }

    /** Routes a `DeviceCapability.PLUGIN_CALL` envelope `{ pluginId, op, args }` to the target plugin. */
    suspend fun handleRemoteCall(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
        if (!initialized) {
            return DeviceCallOutcome.failure(DeviceErrorCode.FAILED, "Mobile plugin manager is not initialized")
        }
        val pluginId = (call.args["pluginId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
            ?: return DeviceCallOutcome.failure(DeviceErrorCode.FAILED, "pluginId is required")
        val op = (call.args["op"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
            ?: return DeviceCallOutcome.failure(DeviceErrorCode.FAILED, "op is required")
        val args = (call.args["args"] as? JsonObject) ?: JsonObject(emptyMap())

        val plugin = byId[pluginId]
            ?: return DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "Unknown mobile plugin '$pluginId'")
        if (!isEnabled(pluginId)) {
            return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "Mobile plugin '$pluginId' is disabled on this device")
        }
        if (HostPermission.SERVER_BRIDGE !in plugin.manifest.permissions) {
            return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "Mobile plugin '$pluginId' does not allow remote calls")
        }
        if (op !in plugin.manifest.ops) {
            return DeviceCallOutcome.failure(DeviceErrorCode.FAILED, "Unsupported op '$op' for plugin '$pluginId'")
        }

        // Ensure accessibility service is healed (for a11y-backed plugins) and plugin is activated before running.
        if (pluginId != VirtualScreenPlugin.PLUGIN_ID) {
            AccessibilityControl.heal(appContext)
        }
        syncLocked()
        if (pluginId !in active) {
            return DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "Mobile plugin '$pluginId' is not active")
        }

        val deadlineMs = runCatching { Instant.parse(call.deadline).toEpochMilli() }.getOrElse { System.currentTimeMillis() + 60_000L }
        val ctx = PluginCallContext(
            callId = call.callId,
            // Only the built-in screen agent scopes its trackers to this live device stream.
            sessionId = if (pluginId == ScreenAgentPlugin.PLUGIN_ID) screenObservationKey(call.sessionId) else call.sessionId,
            op = op,
            args = args,
            deadlineEpochMs = deadlineMs,
            uploadFile = { name, mimeType, bytes, width, height ->
                val upload = DeviceFileUpload(
                    name = name,
                    mimeType = mimeType,
                    dataBase64 = Base64.encodeToString(bytes, Base64.NO_WRAP),
                    width = width,
                    height = height,
                )
                api.uploadDeviceCallFile(call.callId, upload).fileId
            },
        )

        return when (val result = plugin.onRemoteCall(ctx)) {
            is PluginCallResult.Ok -> {
                val highFreqOp = (pluginId == VirtualScreenPlugin.PLUGIN_ID && op in HIGH_FREQ_VIRTUAL_SCREEN_OPS) ||
                    (pluginId == RealtimeCanvasPlugin.PLUGIN_ID && op in HIGH_FREQ_REALTIME_CANVAS_OPS)
                if (!highFreqOp) {
                    refreshStatuses()
                    RiffetDevice.platform.refresh()
                }
                DeviceCallOutcome.success(result.data)
            }
            is PluginCallResult.Error -> DeviceCallOutcome.failure(result.code, result.message)
        }
    }
}
