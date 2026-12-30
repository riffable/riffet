package riffet.shared

import io.ktor.util.sha256
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceLease
import riffet.contracts.DeviceMobilePluginInfo
import riffet.contracts.DeviceReport
import riffet.contracts.RiffetJson
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlin.random.Random
import kotlin.uuid.Uuid
import kotlin.time.Clock
import kotlin.time.Instant

/*
 * The device side of the device channel (docs/DEVICES.md §3 and §5): one entry point for every call
 * the server sends ([DeviceGate]), the loop that holds the stream and reports ([DeviceChannel]), and
 * the seams a platform fills in. Nothing here knows Android; the host supplies [DeviceExecutor] and
 * [DeviceLeaseScheduler].
 */

/** What this platform can do for a call. */
interface DeviceExecutor {
    /** Capabilities usable right now: permission granted, hardware and a handling app present. */
    fun capabilities(): List<String>

    /**
     * Carries out [call]. Cancelled when its deadline passes or the server withdraws it, so anything
     * it put on screen must be taken down in a `finally`.
     */
    suspend fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome

    /** The screen is locked or off, so screen control cannot work. */
    fun screenLocked(): Boolean = false

    /** Generic mobile plugins hosted by this client for `DeviceReport.mobilePlugins`; null when none. */
    fun mobilePlugins(): List<DeviceMobilePluginInfo>? = null
}

/** Wakes the device shortly before each lease (an exact alarm on Android) and survives a restart. */
interface DeviceLeaseScheduler {
    fun schedule(lease: DeviceLease)
    fun cancel(id: String)
    fun held(): Set<String>
}

/**
 * One persisted set of leases. The host serializes calls on its main dispatcher. A channel gets
 * only its own view, so its first heartbeat can never cancel another pairing's alarms.
 */
class DeviceLeaseBook(
    private val preferences: AppPreferences,
    private val arm: (String, DeviceLease, Long) -> Unit,
    private val disarm: (String, DeviceLease) -> Unit,
    private val now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    private val serializer = MapSerializer(String.serializer(), ListSerializer(DeviceLease.serializer()))
    private val leases = runCatching {
        preferences.string(KEY)?.let { RiffetJson.instance.decodeFromString(serializer, it) }
    }.getOrNull().orEmpty().toMutableMap()

    private fun persist(binding: String, next: List<DeviceLease>) {
        if (next.isEmpty()) leases.remove(binding) else leases[binding] = next
        preferences.setString(KEY, if (leases.isEmpty()) null else RiffetJson.instance.encodeToString(serializer, leases))
    }

    private fun due(lease: DeviceLease) = runCatching { Instant.parse(lease.at).toEpochMilliseconds() }.getOrNull()

    fun forBinding(binding: String, current: () -> Boolean): DeviceLeaseScheduler = object : DeviceLeaseScheduler {
        override fun schedule(lease: DeviceLease) {
            if (!current()) return
            val at = due(lease) ?: return
            if (at <= now()) return
            val saved = leases[binding].orEmpty()
            saved.firstOrNull { it.id == lease.id && it.at != lease.at }?.let { disarm(binding, it) }
            persist(binding, saved.filter { it.id != lease.id } + lease)
            arm(binding, lease, at)
        }

        override fun cancel(id: String) {
            if (!current()) return
            val saved = leases[binding].orEmpty()
            val match = saved.firstOrNull { it.id == id } ?: return
            persist(binding, saved - match)
            disarm(binding, match)
        }

        override fun held(): Set<String> = leases[binding].orEmpty().map { it.id }.toSet()
    }

    fun restore(binding: String) {
        val time = now()
        val saved = leases[binding].orEmpty()
        val ahead = saved.filter { lease ->
            val at = due(lease) ?: return@filter false
            if (at <= time) return@filter false
            arm(binding, lease, at)
            true
        }
        if (saved.size != ahead.size) persist(binding, ahead)
    }

    /** Switching pairings pauses the old alarms. Forgetting the pairing deletes its records too. */
    fun pause(binding: String) = leases[binding].orEmpty().forEach { disarm(binding, it) }

    fun forget(binding: String) {
        pause(binding)
        persist(binding, emptyList())
    }

    fun retainBindings(saved: Set<String>) {
        (leases.keys - saved).forEach(::forget)
    }

    fun clear() {
        leases.keys.forEach(::pause)
        leases.clear()
        preferences.setString(KEY, null)
    }

    /** A cancel, reschedule or duplicate broadcast can race an already dispatched alarm. */
    fun consume(binding: String, id: String, scheduledAt: String): Boolean {
        val saved = leases[binding].orEmpty()
        val lease = saved.firstOrNull { it.id == id && it.at == scheduledAt } ?: return false
        persist(binding, saved - lease)
        // An inexact alarm may arrive after the scheduled time. It authorizes reconnecting
        // once, never executing a call. Only the server can supply a still-live call.
        return true
    }

    private companion object {
        const val KEY = "device.leases.by-pairing"
    }
}

/** Runtime permissions a capability may be waiting on; [EXACT_ALARM] is the leases' own, [ACCESSIBILITY] the T1 service. */
enum class DevicePermission { NOTIFICATIONS, LOCATION, CAMERA, EXACT_ALARM, ACCESSIBILITY, RESTRICTED_SETTINGS }

/**
 * Where the T1 accessibility service stands. [RESTRICTED]: Android 13+ blocks turning a sideloaded
 * app's service on until its restricted settings are allowed. [NOT_RUNNING]: listed as enabled, but
 * the system has not bound it (or it was killed).
 */
enum class AccessibilityState { OFF, RESTRICTED, NOT_RUNNING, RUNNING }

/** [canWriteSecure]: `WRITE_SECURE_SETTINGS` was granted over adb, so the app can switch the service itself. */
data class DeviceAccessibility(val state: AccessibilityState, val canWriteSecure: Boolean = false)

/** The maker's settings differ where the instructions do (docs/DEVICES.md §4). */
enum class DeviceMaker { OPPO, XIAOMI, OTHER }

/** One capability as the settings page shows it. [missing] is what would make it usable, or more so. */
data class DeviceCapabilityState(val id: String, val usable: Boolean, val missing: DevicePermission? = null)

/** Local summary of one Reflex rule for on-device owner approval/toggle UI. */
data class LocalReflexRuleItem(
    val id: String,
    val name: String,
    val category: String,
    val appIds: List<String>,
    val approvedByOwner: Boolean,
    val enabled: Boolean,
)

/** Snapshot of on-device Wireless Debugging & T2 virtual display status for Settings UI. */
data class LocalWirelessT2Status(
    val phase: String = "IDLE", // IDLE | DISCOVERING | NEEDS_PAIRING | PAIRING | CONNECTING | BOOTSTRAPPING_DAEMON | READY | FAILED
    val paired: Boolean = false,
    val pairingPort: Int? = null,
    val connectPort: Int? = null,
    val displayId: Int? = null,
    val detail: String? = null,
)

data class DevicePlatformState(
    val capabilities: List<DeviceCapabilityState> = emptyList(),
    /** False when leases fall back to inexact alarms. */
    val exactAlarms: Boolean = true,
    /** Null where the platform has no screen control. */
    val accessibility: DeviceAccessibility? = null,
    /** Local mobile plugins registered on this device (docs/MOBILE-PLUGINS.md). */
    val mobilePlugins: List<DeviceMobilePluginInfo> = emptyList(),
    /** Local Reflex rules (pending approval + approved) for on-device owner management. */
    val reflexRules: List<LocalReflexRuleItem> = emptyList(),
    /** Whether the accessibility floating capsule overlay is turned on locally. */
    val floatingCapsuleEnabled: Boolean = false,
    /** Whether Android NotificationListenerService permission is granted. */
    val notificationListenerGranted: Boolean = false,
    /** Wireless Debugging pairing and T2 virtual-display daemon status. */
    val wirelessT2: LocalWirelessT2Status = LocalWirelessT2Status(),
)

/** The platform half of the settings page: what is usable and how to ask for the rest. */
interface DevicePlatform {
    val state: StateFlow<DevicePlatformState>

    /** Read the permissions again, e.g. on the way back from a system dialog. */
    fun refresh()

    /** Local owner toggle for a mobile plugin hosted on this device. */
    fun setMobilePluginEnabled(pluginId: String, enabled: Boolean) {}

    /** Local owner approval/enablement for a Reflex rule draft. */
    fun approveReflexRule(ruleId: String, enabled: Boolean) {}

    /** Local owner delete for a Reflex rule. */
    fun deleteReflexRule(ruleId: String) {}

    /** Local owner toggle for the floating capsule overlay. */
    fun setFloatingCapsuleEnabled(enabled: Boolean) {}

    /** Opens system Notification Listener settings so the owner can grant access. */
    fun openNotificationListenerSettings() {}

    /** Starts listening for the Wireless Debugging pairing port broadcast. */
    fun startWirelessDiscovery() {}

    /** Stops the Wireless Debugging port discovery. */
    fun stopWirelessDiscovery() {}

    /** Arms the pairing notification + background discovery and opens Developer options. */
    fun beginWirelessPairing() {}

    /** Clears local Wireless Debugging pairing state so the owner can re-pair. */
    fun resetWirelessPairing() {}

    /** Pairs over Wireless Debugging with the six-digit code; null on success, otherwise an error. */
    suspend fun pairWirelessAdb(port: Int, pairingCode: String): String? = "Not supported"

    /** Boots the local T2 virtual-display daemon; null on success, otherwise an error. */
    suspend fun startWirelessT2(port: Int? = null): String? = "Not supported"

    /** Stops the local T2 virtual-display daemon. */
    fun stopWirelessT2() {}

    /** Opens the system Developer options screen. */
    fun openDeveloperOptions() {}

    fun request(permission: DevicePermission)

    /**
     * A random id for this installation, kept where a device-to-device transfer does not copy it (a
     * copy would make the server revoke the phone it came from). Null: [DeviceControl] keeps its own.
     */
    val installationId: String? get() = null

    /** The app's id, which the server's adb grant names. Null where there is nothing to grant. */
    val packageName: String? get() = null

    val maker: DeviceMaker get() = DeviceMaker.OTHER

    /** Puts the accessibility service in the system's enabled list; true once it is running. Needs `canWriteSecure`. */
    suspend fun enableAccessibility(): Boolean = false

    /** Takes the service out of the enabled list and puts it back; true once it is running. Needs `canWriteSecure`. */
    suspend fun restartAccessibility(): Boolean = false
}

/**
 * 允许 Agent 调用这台设备: this device's own switch, which no server setting overrides (docs/DEVICES.md
 * §3「设备侧开关」). Stored on the device only. [platform] is set by a host that can serve calls.
 */
object DeviceControl {
    private const val KEY = "device.allow-control"
    private const val INSTALLATION_KEY = "device.installation-id"
    private val preferences by lazy { createAppPreferences() }
    private val stored by lazy { MutableStateFlow(preferences.string(KEY) == "true") }

    val allowed: StateFlow<Boolean> get() = stored.asStateFlow()

    /** Turning it on must follow a successful owner verification; the caller does that. */
    fun setAllowed(on: Boolean) {
        preferences.setString(KEY, if (on) "true" else null)
        stored.value = on
    }

    var platform: DevicePlatform? = null

    /** Random, made once and kept on this device; the server keeps one record per installation. */
    val installationId: String get() = platform?.installationId
        ?: preferences.string(INSTALLATION_KEY) ?: newInstallationId().also { preferences.setString(INSTALLATION_KEY, it) }

    fun newInstallationId(): String = Random.nextBytes(16).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

    /** Per-app policies for screen control, and the apps it has touched. */
    val apps: DeviceAppPolicies by lazy { DeviceAppPolicies(preferences) }
}

/** Stable across process restarts and route changes. Old pairings lack the server-issued device id. */
internal fun PairedCredential.deviceBinding(): String {
    val identity = deviceId?.takeIf { it.isNotBlank() }?.let { "id:$it" } ?: "legacy:$token"
    return hex(sha256("riffet-device-v1\u0000$origin\u0000$identity".encodeToByteArray()))
}

/** A wakeup has no installed API yet. Verify its owner against the same sealed selection as restore(). */
@Throws(Exception::class)
suspend fun DeviceTokenStore.activeDeviceBinding(expectedOrigin: String?): String? = pairingChanges.withLock {
    val state = pairings()
    if (expectedOrigin != null && state.activeOrigin != expectedOrigin) return@withLock null
    state.servers.firstOrNull { it.origin == state.activeOrigin }?.deviceBinding()
}

/** A finished call's outcome, kept so a replayed call is answered again instead of run twice. */
@Serializable
private data class JournalEntry(
    val callId: String,
    val at: Long,
    val outcome: DeviceCallOutcome,
    val binding: String? = null,
    val keepUntil: Long? = null,
) {
    // The entry is immutable. A delegated property is not part of its wire schema.
    val encoded: String by lazy { RiffetJson.instance.encodeToString(JournalEntry.serializer(), this) }
}

/** All pairings share the retention budget. A gate only sees the immutable binding it opened with. */
class DeviceCallJournal private constructor(private val log: Log, private val binding: String?) {
    constructor(preferences: AppPreferences, now: () -> Long = { Clock.System.now().toEpochMilliseconds() }) :
        this(Log(preferences, now), null)

    private class Log(val preferences: AppPreferences, val now: () -> Long) {
        private val serializer = ListSerializer(JournalEntry.serializer())
        var entries: List<JournalEntry> = runCatching {
            preferences.string(KEY)?.let { RiffetJson.instance.decodeFromString(serializer, it) }
        }.getOrNull().orEmpty()
            set(value) {
                field = value
                val size = value.sumOf { it.encoded.length } + value.size + 2
                preferences.setString(
                    KEY,
                    buildString(size) { value.joinTo(this, separator = ",", prefix = "[", postfix = "]") { it.encoded } },
                )
            }
    }

    fun forBinding(key: String): DeviceCallJournal = DeviceCallJournal(log, key)

    fun forgetBinding(key: String) {
        if (log.entries.any { it.binding == key }) log.entries = log.entries.filterNot { it.binding == key }
    }

    fun retainBindings(saved: Set<String>) {
        // Legacy entries are tombstones: keep refusing unverified replays until they expire.
        val kept = log.entries.filter { it.binding == null || it.binding in saved }
        if (kept.size != log.entries.size) log.entries = kept
    }

    fun outcome(callId: String): DeviceCallOutcome? {
        val oldest = log.now() - RETAIN_MILLIS
        log.entries.firstOrNull { it.binding == binding && it.callId == callId && it.at > oldest }?.let {
            // Decode a fresh result for each replay. A plugin can retain a mutable backing map.
            return RiffetJson.instance.decodeFromString(JournalEntry.serializer(), it.encoded).outcome
        }
        // An unscoped result cannot safely be sent to any server or executed a second time.
        if (binding != null && log.entries.any { it.binding == null && it.callId == callId && it.at > oldest }) {
            return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The original device pairing cannot be verified")
        }
        return null
    }

    fun record(callId: String, outcome: DeviceCallOutcome, keepUntil: Long? = null) {
        val at = log.now()
        val retained = log.entries.filter { (it.callId != callId || it.binding != binding) && at - it.at < RETAIN_MILLIS }
        val added = JournalEntry(callId, at, outcome, binding, keepUntil)
        if (retained.size < LIMIT) {
            log.entries = retained + added
            return
        }
        // Keep live writes ahead of read receipts. Missing deadlines include older journals.
        val victim = retained.indexOfFirst { it.keepUntil != null && it.keepUntil <= at }
        if (victim < 0 && keepUntil == 0L) return
        log.entries = retained.toMutableList().apply { removeAt(victim.coerceAtLeast(0)); add(added) }
    }

    private companion object {
        const val KEY = "device.calls"
        const val LIMIT = 100
        const val RETAIN_MILLIS = 24 * 60 * 60 * 1000L
    }
}

/** A dial owns the lifetime of pending writes and the namespace of screen evidence.
 * A late read from a previous dial cannot overwrite the new dial's observations. */
internal class DeviceDial(parent: Job?) : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<DeviceDial>
    val job = Job(parent)
    val id = Uuid.random()
}

/** For in-memory screen caches only. Keep the wire session id and call journal unchanged. */
suspend fun screenObservationKey(sessionId: String): String =
    currentCoroutineContext()[DeviceDial]?.let { "${it.id}:$sessionId" } ?: sessionId

/** Lifecycle of the connection that delivered the current call. Do not attach jobs to a later dial. */
suspend fun screenConnectionJob(): Job? = currentCoroutineContext()[DeviceDial]?.job

private fun DeviceCall.pluginOp(pluginId: String): String? =
    if (capability == DeviceCapability.PLUGIN_CALL && args["pluginId"] == JsonPrimitive(pluginId))
        (args["op"] as? JsonPrimitive)?.content else null

/** The server keeps a decision watch only for the lifetime of its source frame. */
fun DeviceCall.isDecisionWatch(): Boolean =
    pluginOp("riffet.mobile.screen-agent") == "watch_frame" &&
        (args["args"] as? JsonObject)?.get("decisionWatch") == JsonPrimitive(true)

/** Keep in sync with server boundAction. A partial batch cannot safely start again on redial. */
private val screenGestureWrites = setOf("act_if_unchanged", "act_and_observe", "entry_if_unchanged", "round_if_unchanged", "exit_if_unchanged", "act_gestures")
private val screenFrameReads = setOf("capture_frame", "watch_frame", "wait_visual")
private const val VIRTUAL_SCREEN = "riffet.mobile.virtual-screen"
private val virtualScreenReads = setOf("status", "capture", "list_apps")
private val realtimeWrites = setOf("start", "intent", "stop")
private fun DeviceCall.screenWrite(): Boolean =
    capability == DeviceCapability.SCREEN_ACT || capability == DeviceCapability.SCREEN_ACT_CONDITIONAL ||
        (capability == DeviceCapability.APP_LAUNCH && args["list"] != JsonPrimitive(true)) ||
        capability == DeviceCapability.APP_OPEN || capability == DeviceCapability.OPEN_URL ||
        pluginOp("riffet.mobile.screen-agent") in screenGestureWrites ||
        pluginOp(VIRTUAL_SCREEN)?.let { it !in virtualScreenReads } == true ||
        pluginOp("riffet.mobile.realtime-canvas") in realtimeWrites

private fun DeviceCall.boundToConnection(): Boolean =
    screenWrite() || pluginOp(VIRTUAL_SCREEN) != null || pluginOp("riffet.mobile.screen-agent") in screenFrameReads ||
        pluginOp("riffet.mobile.realtime-canvas") == "summary"

/**
 * The single way a call is carried out: guard (deadline, duplicate) → allowed on this device →
 * capability usable now → execute → record → answer. Every call goes through [handle]; executors
 * are never reached any other way. A call already answered is answered again with the same outcome
 * (the server keeps the first), one in progress is not started twice, and [cancel] stops it.
 */
class DeviceGate(
    private val api: RiffetApi,
    private val executor: DeviceExecutor,
    private val journal: DeviceCallJournal,
    private val scope: CoroutineScope,
    private val allowed: () -> Boolean = { DeviceControl.allowed.value },
    private val now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    private val running = mutableMapOf<String, Job>()
    private val lock = Mutex()

    /** Register in stream order so a following cancel cannot overtake the call. Execution stays asynchronous. */
    fun handle(call: DeviceCall) = handle(call, null)

    internal fun handle(call: DeviceCall, connection: DeviceDial?) {
        val owner = when {
            call.boundToConnection() -> {
                if (connection == null) return
                CoroutineScope(scope.coroutineContext + connection + connection.job)
            }
            connection != null -> CoroutineScope(scope.coroutineContext + connection)
            else -> scope
        }
        owner.launch(start = CoroutineStart.UNDISPATCHED) {
            ensureActive()
            run(call, owner)
        }
    }

    fun cancel(callId: String) {
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            lock.withLock { running[callId] }?.let {
                AppLog.log(TAG, "cancel ${call(callId)}")
                it.cancel()
            }
        }
    }

    private suspend fun run(call: DeviceCall, owner: CoroutineScope) {
        journal.outcome(call.callId)?.let { answered ->
            AppLog.log(TAG, "replayed ${call(call.callId)}: answering again")
            answer(call, answered)
            return
        }
        val deadline = runCatching { Instant.parse(call.deadline).toEpochMilliseconds() }.getOrNull()
        val remaining = deadline?.let { it - now() }
        if (remaining != null && remaining <= 0) {
            AppLog.log(TAG, "expired ${call(call.callId)} ${call.capability}")
            return
        }
        val job = lock.withLock {
            if (running.containsKey(call.callId)) return
            owner.launch(start = CoroutineStart.LAZY) { execute(call, remaining, deadline) }.also { running[call.callId] = it }
        }
        try {
            job.join()
        } finally {
            withContext(NonCancellable) {
                lock.withLock { if (running[call.callId] === job) running.remove(call.callId) }
            }
        }
    }

    private suspend fun execute(call: DeviceCall, remaining: Long?, deadline: Long?) {
        val read = call.capability == DeviceCapability.SCREEN_OBSERVE ||
            (call.capability == DeviceCapability.APP_LAUNCH && call.args["list"] == JsonPrimitive(true))
        val outcome = when {
            !allowed() -> DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "This device does not allow calls")
            call.capability !in executor.capabilities() -> DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "${call.capability} is not available on this device")
            // Screen control (docs/DEVICES.md §5): the owner's stop holds for a minute; a locked screen cannot be read or driven.
            call.capability in CONTROL && DeviceStop.active(now()) -> DeviceCallOutcome.failure(DeviceErrorCode.STOPPED, "The owner stopped screen control on the device; try again in a minute or ask the user")
            call.capability in DeviceCapability.T1 && executor.screenLocked() -> DeviceCallOutcome.failure(DeviceErrorCode.LOCKED, "The screen is locked or off; ask the user to unlock the phone")
            else -> {
                AppLog.log(TAG, "run ${call(call.callId)} ${call.capability}")
                val result = try {
                    if (remaining == null) executor.execute(call, api) else withTimeoutOrNull(remaining) { executor.execute(call, api) }
                } catch (cancellation: CancellationException) {
                    // Older servers may resend a cancelled write. Its first gesture may have landed.
                    if (call.screenWrite()) {
                        journal.record(
                            call.callId,
                            DeviceCallOutcome.failure(
                                "DEVICE_RESULT_UNKNOWN",
                                "Screen operation interrupted. Observe before taking another action.",
                            ),
                            deadline,
                        )
                    }
                    throw cancellation
                } catch (failure: Throwable) {
                    AppLog.log(TAG, "failed ${call(call.callId)} ${failure::class.simpleName}: ${failure.message}")
                    DeviceCallOutcome.failure(DeviceErrorCode.FAILED, failure.message ?: failure::class.simpleName)
                }
                // Past the deadline the server has already answered DEVICE_TIMEOUT; nothing to send.
                result ?: run {
                    if (call.screenWrite()) {
                        journal.record(
                            call.callId,
                            DeviceCallOutcome.failure("DEVICE_RESULT_UNKNOWN", "Observe after the deadline."),
                            deadline,
                        )
                    }
                    AppLog.log(TAG, "deadline passed ${call(call.callId)}")
                    return
                }
            }
        }
        AppLog.log(TAG, "done ${call(call.callId)} ok=${outcome.ok} ${outcome.code ?: ""}")
        // Live captures and decision watches cannot be replayed. Writes still retain their receipts.
        if (call.pluginOp(VIRTUAL_SCREEN) != "capture" && !call.isDecisionWatch()) {
            journal.record(call.callId, outcome, if (read) 0L else deadline)
        }
        answer(call, outcome)
    }

    /**
     * Retries a lost answer until a little past the deadline. A 404 or 409 means the server no longer
     * waits for it (unknown, closed or timed out), so it is dropped.
     */
    private suspend fun answer(call: DeviceCall, outcome: DeviceCallOutcome) {
        val deadline = runCatching { Instant.parse(call.deadline).toEpochMilliseconds() }.getOrNull() ?: (now() + ANSWER_GRACE_MILLIS)
        var attempt = 0
        while (true) {
            try {
                api.postDeviceCallResult(call.callId, outcome)
                return
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: RiffetHttpException) {
                AppLog.log(TAG, "answer ${call(call.callId)} rejected ${failure.status} ${failure.code}")
                if (failure.status in 400..499) return
            } catch (failure: RiffetUnauthenticatedException) {
                return
            } catch (failure: Throwable) {
                AppLog.log(TAG, "answer ${call(call.callId)} failed ${failure::class.simpleName}")
            }
            if (now() > deadline + ANSWER_GRACE_MILLIS) return
            delay(RetryPolicy().delayFor(attempt++))
        }
    }

    private fun call(callId: String) = "call=" + callId.take(8)

    private companion object {
        const val TAG = "device"
        /** What the stop refuses; reading the screen stays possible. */
        val CONTROL = setOf(DeviceCapability.SCREEN_ACT, DeviceCapability.SCREEN_ACT_CONDITIONAL, DeviceCapability.APP_LAUNCH, DeviceCapability.APP_OPEN)
        const val ANSWER_GRACE_MILLIS = 60_000L
    }
}

/**
 * Holds `/api/devices/me/stream` for one server while [run] is collected: reports before each dial,
 * passes calls to [gate] and leases to [leases]. After a dial's replay (up to its first heartbeat)
 * a lease the server no longer sent is dropped, since its cancel may have gone out while offline.
 */
class DeviceChannel(
    private val api: RiffetApi,
    private val executor: DeviceExecutor,
    private val gate: DeviceGate,
    private val leases: DeviceLeaseScheduler,
    private val platform: String,
    private val appVersion: String,
    private val allowed: () -> Boolean = { DeviceControl.allowed.value },
    private val installationId: () -> String = { DeviceControl.installationId },
    /** After each successful report, e.g. to leave the installation id where the server's adb can read it. */
    private val afterReport: (DeviceReport) -> Unit = {},
) {
    private var session: DeviceStreamSession? = null
    private var reported: DeviceReport? = null
    private val reportLock = Mutex()
    private val _self = MutableStateFlow<PublicDevice?>(null)

    /** This device as the server last returned it. */
    val self: StateFlow<PublicDevice?> = _self.asStateFlow()

    private fun current() = DeviceReport(
        platform = platform,
        appVersion = appVersion,
        capabilities = executor.capabilities(),
        allowControl = allowed(),
        installationId = installationId(),
        mobilePlugins = executor.mobilePlugins()?.takeIf { it.isNotEmpty() },
    )

    /** `PUT /api/devices/me`; failures propagate so a dial waits out its backoff instead of opening blind. */
    suspend fun report() = reportLock.withLock { sendReport(current()) }

    private suspend fun sendReport(next: DeviceReport) {
        _self.value = api.reportDevice(next)
        reported = next
        afterReport(next)
        AppLog.log("device", "reported ${next.capabilities.joinToString(",")} allow=${next.allowControl}")
    }

    /** Sends the report again if a permission or the switch changed since the last one. */
    suspend fun reportIfChanged() = reportLock.withLock {
        val next = current()
        if (reported == null || reported == next) return@withLock
        try {
            sendReport(next)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (failure: Throwable) {
            AppLog.log("device", "report failed ${failure::class.simpleName}: ${failure.message}")
        }
    }

    fun kick() {
        session?.kick()
    }

    suspend fun run() {
        val opened = api.deviceStream(beforeDial = ::report)
        session = opened
        val channelJob = currentCoroutineContext()[Job]
        var connection: DeviceDial? = null
        val seen = mutableSetOf<String>()
        var replaying = false
        try {
            opened.events.collect { event ->
                when (event) {
                    is DeviceStreamEvent.Call -> gate.handle(event.call, connection)
                    is DeviceStreamEvent.Cancel -> gate.cancel(event.callId)
                    is DeviceStreamEvent.Lease -> {
                        if (replaying) seen += event.lease.id
                        leases.schedule(event.lease)
                    }
                    is DeviceStreamEvent.LeaseCancel -> leases.cancel(event.id)
                    DeviceStreamEvent.Connected -> {
                        connection = DeviceDial(channelJob)
                        replaying = true
                        seen.clear()
                    }
                    DeviceStreamEvent.Disconnected -> {
                        connection?.job?.cancel()
                        connection = null
                    }
                    DeviceStreamEvent.Heartbeat -> if (replaying) {
                        replaying = false
                        (leases.held() - seen).forEach(leases::cancel)
                    }
                }
            }
        } finally {
            connection?.job?.cancel()
            session = null
        }
    }
}
