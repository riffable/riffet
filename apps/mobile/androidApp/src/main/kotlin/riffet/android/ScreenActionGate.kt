package riffet.android

import android.app.KeyguardManager
import android.content.Context
import android.os.PowerManager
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
import riffet.shared.AppLog
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import riffet.shared.DeviceGrants
import riffet.shared.DeviceStop
import riffet.shared.RiffetApi
import riffet.shared.RiskCategory
import riffet.shared.ScreenRefs
import riffet.shared.createAppPreferences
import riffet.shared.screenObservationKey
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean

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
internal const val GATE_READBACK_MILLIS = 150L
internal const val GATE_RETURN_MILLIS = 3000L
internal const val GATE_LAUNCH_MILLIS = 5000L
internal const val GATE_TYPED_MEMORY_MILLIS = 10 * 60_000L
internal const val GATE_TYPE_TOKEN_TTL_MILLIS = 5000L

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
    private val sessions = object : LinkedHashMap<String, ScreenRefs>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ScreenRefs>?) = size > GATE_MAX_SESSIONS
    }
    private val lock = Mutex()
    internal val grants by lazy { DeviceGrants(createAppPreferences()) }
    internal val policies get() = DeviceControl.apps

    /** The last text typed and where: what a later tap on 发送 sends. */
    internal var lastTyped: Triple<String?, String, Long>? = null

    /**
     * Single-use, short-lived authorization token allowing [RiffetImeService] to commit text or
     * submit an editor action. Minted only by [ScreenActionGate] while holding [lock] and when
     * [DeviceStop] is inactive, and invalidated immediately on [DeviceStop.stop], expiry, or use.
     */
    internal class TypeToken internal constructor(
        private val issuedAtMs: Long,
        val targetPackage: String? = null,
        private val ttlMs: Long = GATE_TYPE_TOKEN_TTL_MILLIS,
        private val clockMs: () -> Long = { System.currentTimeMillis() },
    ) {
        private val revoked = AtomicBoolean(false)

        fun matchesEditor(editorPackage: String?): Boolean =
            targetPackage != null && editorPackage == targetPackage

        fun isValid(): Boolean {
            if (revoked.get()) return false
            val now = clockMs()
            if (DeviceStop.active(now)) return false
            return now >= issuedAtMs && now - issuedAtMs <= ttlMs
        }

        fun revoke() {
            revoked.set(true)
        }

        internal fun consume(): Boolean {
            val now = clockMs()
            if (DeviceStop.active(now) || now < issuedAtMs || now - issuedAtMs > ttlMs) return false
            return revoked.compareAndSet(false, true)
        }
    }

    internal fun mintTypeToken(
        targetPackage: String?,
        ttlMs: Long = GATE_TYPE_TOKEN_TTL_MILLIS,
        clockMs: () -> Long = { System.currentTimeMillis() },
    ): TypeToken {
        check(lock.isLocked) { "TypeToken must be minted while holding ScreenActionGate.lock" }
        val now = clockMs()
        if (DeviceStop.active(now)) {
            throw ConditionFailure(DeviceErrorCode.STOPPED, "The owner stopped control")
        }
        return TypeToken(issuedAtMs = now, targetPackage = targetPackage, ttlMs = ttlMs, clockMs = clockMs)
    }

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
        val refs = synchronized(sessions) { sessions.getOrPut(key) { ScreenRefs(includeLineBreaks = true) } }
        return lock.withLock {
            when (call.capability) {
                DeviceCapability.SCREEN_OBSERVE -> observe(service, refs, call, api)
                DeviceCapability.SCREEN_ACT, DeviceCapability.SCREEN_ACT_CONDITIONAL -> {
                    val (outcome, _) = HostArbiter.instance.withExclusiveLease("screen-agent:${call.sessionId}", allowObstacleClear = call.capability == DeviceCapability.SCREEN_ACT) {
                        controlled { act(service, refs, call) }
                    }
                    outcome
                }
                DeviceCapability.APP_LAUNCH -> if (call.bool("list") == true) {
                    listApps(call.string("query"))
                } else {
                    val (outcome, _) = HostArbiter.instance.withExclusiveLease("screen-agent:${call.sessionId}", allowObstacleClear = true) {
                        controlled { launch(service, refs, call) }
                    }
                    outcome
                }
                else -> DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "${call.capability} is not a screen capability")
            }
        }
    }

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

    /** A visual gesture takes its own arbiter lease. Share the owner's touch watcher with T1. */
    suspend fun controlledGesture(block: suspend () -> DeviceCallOutcome): DeviceCallOutcome =
        lock.withLock { controlled(block) }

    /**
     * Runs a control call with the ongoing 停止 notification up. The owner touching the screen
     * meanwhile counts as 停止: they took over.
     */
    private suspend fun controlled(block: suspend () -> DeviceCallOutcome): DeviceCallOutcome {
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

internal fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
internal fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull
internal fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
internal fun DeviceCall.string(key: String) = args.string(key)
internal fun DeviceCall.bool(key: String) = args.bool(key)
