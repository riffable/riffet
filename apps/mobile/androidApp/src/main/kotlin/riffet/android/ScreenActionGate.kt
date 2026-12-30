package riffet.android

import android.app.KeyguardManager
import android.content.Context
import android.os.PowerManager
import androidx.core.content.pm.PackageInfoCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.mobile.plugin.PluginCallResult
import riffet.shared.AppLog
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import riffet.shared.DeviceGrants
import riffet.shared.DeviceStop
import riffet.shared.RiffetApi
import riffet.shared.RiskCategory
import riffet.shared.createAppPreferences
import riffet.shared.screenObservationKey
import java.time.Instant

internal const val GATE_MAX_SESSIONS = 8
internal const val GATE_MAX_STEPS = 20
internal const val GATE_MAX_APPS = 300
internal const val GATE_SHOT_EDGE = 1280
internal const val GATE_TAP_MILLIS = 60L
internal const val GATE_LONG_PRESS_MILLIS = 700L
internal const val GATE_SWIPE_MILLIS = 350L
internal const val GATE_QUIET_MILLIS = 500L
internal const val GATE_SETTLE_QUIET_MILLIS = 300L
internal const val GATE_SETTLE_MAX_MILLIS = 1500L
internal const val GATE_EVENT_LAG_MILLIS = 120L
internal const val GATE_POLL_MILLIS = 50L
internal const val GATE_FOCUS_WAIT_MILLIS = 450L
internal const val GATE_READBACK_MILLIS = 150L
internal const val GATE_RETURN_MILLIS = 3000L
internal const val GATE_LAUNCH_MILLIS = 5000L
internal const val GATE_TYPED_MEMORY_MILLIS = 10 * 60_000L

/**
 * ActionGate (docs/DEVICES.md §5): the only way a call reaches the screen. Every step goes guard →
 * risk → authorisation → execute → verify, and its outcome (target, category, who authorised it)
 * goes back in the result, which the server records. The accessibility service's gestures and node
 * actions are called from nowhere else. [DeviceGate][riffet.shared.DeviceGate] in front of it has
 * already checked the switch, the capability, the stop and the lock.
 */
internal class ScreenActionGate(private val rawContext: Context) {
    internal val context get() = riffet.shared.AppLanguages.localize(rawContext)

    /** One conversation's refs per session, a few sessions at a time. */
    private val sessions = object : LinkedHashMap<String, ScreenSession>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ScreenSession>?) = size > GATE_MAX_SESSIONS
    }
    private val lock = Mutex()
    internal val grants by lazy { DeviceGrants(createAppPreferences()) }
    internal val policies get() = DeviceControl.apps

    /** The last text typed and where: what a later tap on 发送 sends. */
    internal var lastTyped: Triple<String?, String, Long>? = null

    fun capabilities(): List<String> = if (AccessibilityControl.reachable(context)) DeviceCapability.T1 else emptyList()

    fun locked(): Boolean {
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        val power = context.getSystemService(PowerManager::class.java)
        return keyguard?.isKeyguardLocked == true || power?.isInteractive == false
    }

    suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
        val service = RiffetAccessibilityService.instance.value
            ?: return DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "The accessibility service is off on this device")
        // Pre-authorization (`device_authorize`) waits on human input and does NOT hold the screen arbiter lease.
        if (call.capability == DeviceCapability.SCREEN_ACT) {
            (call.args["authorize"] as? JsonObject)?.let { return authorize(call, it) }
        }
        val key = screenObservationKey(call.sessionId)
        return lock.withLock {
            val session = sessions.getOrPut(key) { ScreenSession() }
            val refs = session.refs
            when (call.capability) {
                DeviceCapability.SCREEN_OBSERVE -> observe(service, refs, call, api)
                DeviceCapability.SCREEN_ACT, DeviceCapability.SCREEN_ACT_CONDITIONAL -> {
                    val (outcome, _) = HostArbiter.instance.withExclusiveLease("screen-agent:${call.sessionId}", allowObstacleClear = call.capability == DeviceCapability.SCREEN_ACT) {
                        controlled(context) {
                            session.act(call, ::installedVersion) {
                                act(service, refs, it)
                            }
                        }
                    }
                    outcome
                }
                DeviceCapability.APP_LAUNCH, DeviceCapability.APP_OPEN -> {
                    val legacy = call.capability == DeviceCapability.APP_LAUNCH
                    if (legacy && call.bool("list") == true) return@withLock listApps(call.string("query"))
                    val (outcome, _) = HostArbiter.instance.withExclusiveLease("screen-agent:${call.sessionId}", allowObstacleClear = legacy) {
                        controlled(context) { launch(service, refs, call) }
                    }
                    outcome
                }
                else -> DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "${call.capability} is not a screen capability")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun installedVersion(pkg: String): Long? = runCatching {
        PackageInfoCompat.getLongVersionCode(context.packageManager.getPackageInfo(pkg, 0))
    }.getOrNull()

    internal fun canObserve(service: RiffetAccessibilityService, pkg: String?): Boolean =
        pkg != null && !locked() && !DeviceStop.active() && DeviceControl.allowed.value &&
            RiffetAccessibilityService.instance.value === service && policies.policy(pkg) != AppPolicy.BLOCK

    internal fun checkControl(service: RiffetAccessibilityService, pkg: String) {
        if (DeviceStop.active()) throw ConditionFailure(DeviceErrorCode.STOPPED, "The owner stopped control")
        if (locked()) throw ConditionFailure(DeviceErrorCode.LOCKED, "The screen is locked")
        if (!DeviceControl.allowed.value || RiffetAccessibilityService.instance.value !== service || policies.policy(pkg) == AppPolicy.BLOCK) {
            throw ConditionFailure(DeviceErrorCode.NOT_ALLOWED, "Screen control is no longer available")
        }
    }

    internal fun timeLeft(call: DeviceCall): Long? = runCatching { Instant.parse(call.deadline).toEpochMilli() - System.currentTimeMillis() }.getOrNull()

    internal fun invalid(message: String) = DeviceCallOutcome.failure(DeviceErrorCode.FAILED, message)

    internal fun ok(action: String, extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}) = buildJsonObject {
        put("action", action)
        put("ok", true)
        extra()
    }

    internal fun failed(action: String, code: String, message: String?, target: String? = null, category: RiskCategory? = null) = buildJsonObject {
        put("action", action)
        put("ok", false)
        put("code", code)
        message?.let { put("message", it) }
        target?.let { put("target", it) }
        category?.let { put("category", it.wire) }
    }
}

/** Install the touch watcher only after acquiring the screen, never over another owner's lease. */
internal suspend fun controlledGesture(context: Context, block: suspend () -> PluginCallResult): PluginCallResult =
    controlled(context) {
        var result: PluginCallResult? = null
        if (stoppable { result = block() }) {
            PluginCallResult.Error(DeviceErrorCode.STOPPED, "The owner stopped screen control")
        } else checkNotNull(result)
    }

/**
 * Runs a control call with the ongoing 停止 notification up. The owner touching the screen
 * meanwhile counts as 停止: they took over.
 */
private suspend fun <T> controlled(context: Context, block: suspend () -> T): T {
    DeviceNotices.controlStarted(context)
    val unwatch = RiffetAccessibilityService.instance.value?.watchTouches {
        AppLog.log("device", "the owner touched the screen")
        DeviceStop.stop()
    }
    try {
        return block()
    } finally {
        unwatch?.invoke()
        DeviceNotices.controlEnded(context)
    }
}

/** True when the owner's stop cut [block] short. */
internal suspend fun stoppable(block: suspend () -> Unit): Boolean = coroutineScope {
    val started = System.currentTimeMillis()
    val work = async { block() }
    val watcher = launch { DeviceStop.until.first { it > started + 1 && DeviceStop.active() }; work.cancel() }
    try {
        work.await()
        false
    } catch (cancellation: CancellationException) {
        if (!DeviceStop.active()) throw cancellation
        AppLog.log("device", "control stopped by the owner")
        true
    } finally {
        watcher.cancel()
    }
}

internal fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
internal fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull
internal fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
internal fun DeviceCall.string(key: String) = args.string(key)
internal fun DeviceCall.bool(key: String) = args.bool(key)
