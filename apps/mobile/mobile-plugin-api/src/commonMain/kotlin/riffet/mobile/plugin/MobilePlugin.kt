package riffet.mobile.plugin

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/** Capabilities a mobile plugin must explicitly declare in its [MobilePluginManifest]. */
enum class HostPermission(val wire: String) {
    EVENTS_READ("events.read"),
    NODES_QUERY("nodes.query"),
    VISION_CAPTURE("vision.capture"),
    ACT_DISCRETE("act.discrete"),
    ACT_GESTURE("act.gesture"),
    APP_LAUNCH("app.launch"),
    SERVER_BRIDGE("server.bridge"),
    STORAGE("storage"),
    NOTIFICATIONS_READ("notifications.read"),
    NOTIFICATIONS_REPLY("notifications.reply"),
    EVENT_PUSH("event.push"),
    REALTIME_CANVAS("realtime.canvas"),
    ;

    companion object {
        fun of(wire: String): HostPermission? = entries.firstOrNull { it.wire == wire }
    }
}

/** Which foreground packages a plugin may observe or act upon. */
sealed interface AppScope {
    /** Any app not blocked by the owner's device policy (banking/payment apps stay blocked). */
    data object AllNonBlocked : AppScope

    /** Restricted to packages explicitly approved by the owner on the device. */
    data class Allowlist(val packages: Set<String>) : AppScope

    fun allows(packageName: String?): Boolean = when (this) {
        AllNonBlocked -> true
        is Allowlist -> packageName != null && packageName in packages
    }
}

/** Static descriptor exposed to the host registry, settings UI, and server `DeviceReport`. */
data class MobilePluginManifest(
    val id: String,
    val name: String,
    val version: String,
    val defaultEnabled: Boolean = false,
    val permissions: Set<HostPermission>,
    val appScope: AppScope = AppScope.AllNonBlocked,
    /** Remote operations accepted via `plugin.call({ pluginId, op, args })`. */
    val ops: Set<String> = emptySet(),
)

/** Context handed to [MobilePlugin.onRemoteCall] for a single `plugin.call` invocation. */
data class PluginCallContext(
    val callId: String,
    val sessionId: String,
    val op: String,
    val args: JsonObject,
    val deadlineEpochMs: Long,
    /** Uploads a binary attachment (e.g. snapshot/board JPEG) and returns its server `fileId`. */
    val uploadFile: suspend (name: String, mimeType: String, bytes: ByteArray, width: Int?, height: Int?) -> String,
)

/** Outcome returned by a mobile plugin for a remote operation. */
sealed interface PluginCallResult {
    data class Ok(val data: JsonObject = JsonObject(emptyMap())) : PluginCallResult
    data class Error(val code: String, val message: String) : PluginCallResult
}

/** Per-plugin isolated key-value persistence owned by the host. */
interface PluginStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String?)
    fun keys(): Set<String>
}

/**
 * The sole host surface passed to a [MobilePlugin] on activation (docs/MOBILE-PLUGINS.md §2).
 * Every port enforces the plugin's declared [HostPermission]s, [AppScope], [ScreenArbiter] leases,
 * and [SafetyGate] rules; raw Android services are never exposed.
 */
interface MobilePluginHost {
    val pluginId: String
    val signals: SignalBus
    val nodes: NodeQueryPort
    val vision: VisionPipe
    val actuator: Actuator
    val arbiter: ScreenArbiter
    val safety: SafetyGate
    val storage: PluginStorage
    val notifications: NotificationPort? get() = null
    val eventPush: EventPushPort? get() = null
    val realtimeCanvas: RealtimeCanvasPort? get() = null
    val clockMs: () -> Long
    fun log(message: String)
}

/**
 * Contract implemented by every Riffet mobile plugin module (`:plugins:reflex`,
 * `:plugins:notifications`, `:plugins:screen-agent`, etc.).
 */
interface MobilePlugin {
    val manifest: MobilePluginManifest

    /** Called when the owner enables the plugin and the host binds it. */
    suspend fun onActivate(host: MobilePluginHost) {}

    /** Called when the owner disables the plugin or the host shuts down. */
    suspend fun onDeactivate() {}

    /** Handles a server-originated `plugin.call({ pluginId, op, args })`. */
    suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult =
        PluginCallResult.Error("DEVICE_FAILED", "Operation '${ctx.op}' is not supported by ${manifest.id}")
}

/** Wire summary for reporting mobile plugins in `DeviceReport.mobilePlugins`. */
@Serializable
data class MobilePluginStatus(
    val id: String,
    val name: String,
    val version: String,
    val enabled: Boolean,
    val permissions: List<String>,
    val ops: List<String>,
    val appScope: String,
    val allowedPackages: List<String>? = null,
)
