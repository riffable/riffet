package riffet.mobile.plugin.realtimecanvas

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_SUMMARY_BYTES
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.DeviceEventEnvelope
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.HostSignal
import riffet.mobile.plugin.LeasePriority
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.RealtimeCanvasSessionSpec
import riffet.mobile.plugin.SafetyDecision
import riffet.mobile.plugin.SafetyVerdict
import kotlin.concurrent.Volatile

/**
 * Realtime Canvas mobile plugin (`riffet.mobile.realtime-canvas`).
 *
 * Security & coordination invariants:
 * - Default disabled (`defaultEnabled = false`) and default empty allowlist
 *   (`AppScope.Allowlist(emptySet())`); the owner must explicitly allowlist target packages locally.
 * - Re-checks `SafetyGate.isStopped()` and `SafetyGate.checkAction(...)` before every op and tick.
 *   Blocked packages, out-of-scope packages, payment/IAP overlays, and owner emergency stops
 *   immediately release all multi-touch slots, abort the session, and release the arbiter lease.
 * - Holds an exclusive main-screen lease via `ScreenArbiter.tryAcquireLease` (`allowObstacleClear =
 *   false`), preventing concurrent touch injection with `screen-agent` audit mode.
 * - Never returns raw high-FPS frame images in `summary` (compact `L0StateSummary v1` JSON only).
 */
class RealtimeCanvasPlugin(
    initialAllowedPackages: Set<String> = emptySet(),
) : MobilePlugin {

    @Volatile
    private var allowedPackages: Set<String> = initialAllowedPackages.toSet()

    override val manifest: MobilePluginManifest
        get() = MobilePluginManifest(
            id = PLUGIN_ID,
            name = "实时画布操控",
            version = VERSION,
            defaultEnabled = false,
            permissions = setOf(
                HostPermission.EVENTS_READ,
                HostPermission.VISION_CAPTURE,
                HostPermission.ACT_GESTURE,
                HostPermission.SERVER_BRIDGE,
                HostPermission.EVENT_PUSH,
                HostPermission.REALTIME_CANVAS,
            ),
            appScope = AppScope.Allowlist(allowedPackages),
            ops = OPERATIONS,
        )

    private class Activation(
        val host: MobilePluginHost,
        val watcherScope: CoroutineScope,
        val watcherJob: Job,
    )

    @Volatile
    private var activation: Activation? = null
    val isActive: Boolean get() = activation != null

    private val stateMutex = Mutex()
    private var activeSession: RealtimeCanvasState? = null
    private var lastAbortCode: String? = null
    private var lastAbortReason: String? = null

    /** Local owner-only allowlist update seam (never exposed to remote ops). */
    fun setAllowedPackages(packages: Set<String>) {
        allowedPackages = packages.mapNotNull { it.trim().takeIf(String::isNotEmpty) }.toSet()
    }

    override suspend fun onActivate(host: MobilePluginHost) {
        activation?.watcherScope?.cancel()
        val watcherScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val watcherJob = watcherScope.launch {
            host.signals.signals.collect { signal ->
                when (signal) {
                    is HostSignal.EmergencyStopped -> {
                        abortSessionLocked(
                            host = host,
                            nextPhase = RealtimeSessionPhase.STOPPED,
                            code = RealtimeCanvasErrors.STOPPED,
                            reason = signal.reason,
                            cancelTouches = false,
                        )
                    }
                    is HostSignal.ActivityChanged -> {
                        checkForegroundSignal(host, signal.place.packageName, signal.place.activityName)
                    }
                    else -> Unit
                }
            }
        }
        activation = Activation(host, watcherScope, watcherJob)
        host.log("realtime-canvas activated")
    }

    /** Synchronous revocation hook called when the owner turns off this plugin. */
    fun revoke() {
        val prev = activation
        activation = null
        prev?.watcherScope?.cancel()
    }

    override suspend fun onDeactivate() {
        val host = activation?.host
        revoke()
        if (host != null) {
            abortSessionLocked(
                host = host,
                nextPhase = RealtimeSessionPhase.STOPPED,
                code = RealtimeCanvasErrors.STOPPED,
                reason = "plugin_deactivated",
                cancelTouches = false,
            )
        } else {
            stateMutex.withLock {
                activeSession?.transitionAndReleaseSlots(RealtimeSessionPhase.STOPPED, "plugin_deactivated")
                activeSession = null
            }
        }
    }

    /**
     * Advances the on-device L0 loop by one tick, enforcing the same safety & stop guards before
     * recording sequence progression and active touch slots. Returns `null` if aborted by safety/stop.
     */
    suspend fun recordLoopTick(
        trigger: String = "periodic",
        selfHpPct: Int? = null,
        activeSlots: Set<Int>? = null,
        visibleTexts: Iterable<String> = emptyList(),
    ): Long? {
        val host = activation?.host ?: return null
        val guardError = checkRuntimeGuards(host, visibleTexts)
        if (guardError != null) return null
        return stateMutex.withLock {
            val session = activeSession ?: return@withLock null
            session.recordTick(
                nowMs = host.clockMs(),
                trigger = trigger,
                selfHpPct = selfHpPct,
                slots = activeSlots,
            )
        }
    }

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val current = activation ?: return PluginCallResult.Error(
            RealtimeCanvasErrors.FAILED,
            "realtime-canvas is not activated",
        )
        val h = current.host
        return when (ctx.op) {
            OP_START -> handleStart(h, ctx)
            OP_SUMMARY -> handleSummary(h, ctx)
            OP_INTENT -> handleIntent(h, ctx)
            OP_STOP -> handleStop(h, ctx)
            OP_STATUS -> handleStatus(h)
            else -> PluginCallResult.Error(
                RealtimeCanvasErrors.FAILED,
                "Operation '${ctx.op}' is not supported by $PLUGIN_ID",
            )
        }
    }

    // -- Remote ops --------------------------------------------------------------------------

    private suspend fun handleStart(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        if (h.safety.isStopped()) {
            abortSessionLocked(h, RealtimeSessionPhase.STOPPED, RealtimeCanvasErrors.STOPPED, "Owner emergency stop is active", false)
            return PluginCallResult.Error(RealtimeCanvasErrors.STOPPED, "Owner emergency stop is active")
        }
        val config = RealtimeSessionConfig.parse(ctx.sessionId, ctx.args).getOrElse { err ->
            return PluginCallResult.Error(RealtimeCanvasErrors.INVALID_ARGUMENT, err.message ?: "Invalid start arguments")
        }
        val scope = AppScope.Allowlist(allowedPackages)
        if (!scope.allows(config.packageName)) {
            return PluginCallResult.Error(
                RealtimeCanvasErrors.NOT_ALLOWED,
                "Package '${config.packageName}' is not in the owner's realtime-canvas allowlist",
            )
        }

        val activePlace = h.signals.activePlace() ?: h.signals.currentPlace.value
        val activeActivity = activePlace?.takeIf { it.packageName == config.packageName }?.activityName
        val targetVerdict = h.safety.checkAction(config.packageName, activeActivity)
        if (!targetVerdict.allowed) {
            return verdictError(h, targetVerdict)
        }
        if (activePlace != null && activePlace.packageName.isNotBlank() && activePlace.packageName != config.packageName) {
            val fgVerdict = h.safety.checkAction(activePlace.packageName, activePlace.activityName)
            if (!fgVerdict.allowed) {
                return verdictError(h, fgVerdict)
            }
        }

        val leaseOwnerId = "$LEASE_OWNER_PREFIX:${ctx.sessionId}"
        return stateMutex.withLock {
            val existing = activeSession
            if (existing != null) {
                return@withLock PluginCallResult.Error(
                    RealtimeCanvasErrors.BUSY,
                    "Realtime canvas session '${existing.config.sessionId}' is already active on display ${existing.config.displayId}",
                )
            }
            val acquired = h.arbiter.tryAcquireLease(
                ownerId = leaseOwnerId,
                displayId = config.displayId,
                priority = LeasePriority.FOREGROUND_EXCLUSIVE,
                allowObstacleClear = false,
            )
            if (!acquired) {
                val currentOwner = h.arbiter.activeOwner(config.displayId) ?: "another controller"
                return@withLock PluginCallResult.Error(
                    RealtimeCanvasErrors.BUSY,
                    "Display ${config.displayId} is currently held by $currentOwner",
                )
            }
            val port = h.realtimeCanvas
            if (port != null && port.available) {
                val started = runCatching {
                    port.startSession(
                        RealtimeCanvasSessionSpec(
                            sessionId = config.sessionId,
                            packageName = config.packageName,
                            width = config.width,
                            height = config.height,
                            fps = config.fps,
                            leaseMs = config.leaseMs,
                            displayId = config.displayId,
                        ),
                    )
                }.getOrDefault(false)
                if (!started) {
                    h.arbiter.releaseLease(leaseOwnerId, config.displayId)
                    return@withLock PluginCallResult.Error(
                        RealtimeCanvasErrors.FAILED,
                        "Realtime canvas transport failed to start for ${config.packageName}",
                    )
                }
            }
            val nowMs = h.clockMs()
            val state = RealtimeCanvasState(config, leaseOwnerId, nowMs)
            activeSession = state
            lastAbortCode = null
            lastAbortReason = null
            PluginCallResult.Ok(
                buildJsonObject {
                    put("started", true)
                    put("session_id", config.sessionId)
                    put("package_name", config.packageName)
                    put("display_id", config.displayId)
                    put("width", config.width)
                    put("height", config.height)
                    put("fps", config.fps)
                    put("lease_ms", config.leaseMs)
                    put("heartbeat_ms", config.heartbeatMs)
                    put("seq", state.currentSeq)
                    put("arbiter_owner", leaseOwnerId)
                },
            )
        }
    }

    private suspend fun handleSummary(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val guardError = checkRuntimeGuards(h, visibleTexts = emptyList())
        if (guardError != null) return guardError

        return stateMutex.withLock {
            val session = activeSession ?: return@withLock PluginCallResult.Error(
                RealtimeCanvasErrors.NO_SESSION,
                "No active realtime canvas session",
            )
            val summary = session.buildSummary(h.clockMs())
            val bytes = summary.serializedByteSize()
            if (!summary.withinBudget()) {
                return@withLock PluginCallResult.Error(
                    RealtimeCanvasErrors.BUDGET_EXCEEDED,
                    "Summary size $bytes exceeds budget $REALTIME_CANVAS_BUDGET_MAX_SUMMARY_BYTES bytes",
                )
            }
            PluginCallResult.Ok(
                buildJsonObject {
                    put("summary", summary.toJsonObject())
                    put("bytes", bytes)
                },
            )
        }
    }

    private suspend fun handleIntent(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val guardError = checkRuntimeGuards(h, visibleTexts = emptyList())
        if (guardError != null) return guardError

        val nowMs = h.clockMs()
        val intent = L1TacticalIntent.parse(ctx.args, nowMs).getOrElse { err ->
            return PluginCallResult.Error(RealtimeCanvasErrors.INVALID_ARGUMENT, err.message ?: "Invalid intent arguments")
        }

        return stateMutex.withLock {
            val session = activeSession ?: return@withLock PluginCallResult.Error(
                RealtimeCanvasErrors.NO_SESSION,
                "No active realtime canvas session",
            )
            when (val applied = session.applyIntent(intent, nowMs)) {
                is IntentApplyResult.Stale -> PluginCallResult.Error(
                    RealtimeCanvasErrors.STALE_INTENT,
                    applied.reason,
                )
                is IntentApplyResult.Accepted -> PluginCallResult.Ok(
                    buildJsonObject {
                        put("accepted", true)
                        put("intent_id", applied.intent.intentId)
                        put("seq", applied.currentSeq)
                        put("based_on_seq", applied.intent.basedOnSeq)
                        put("mode", applied.intent.mode)
                        put("ttl_ms", applied.intent.ttlMs)
                        put("expires_at_ms", applied.intent.expiresAtMs)
                        put("fallback_on_expire", applied.intent.fallbackOnExpire)
                    },
                )
            }
        }
    }

    private suspend fun handleStop(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val reason = ctx.args.stringField("reason")?.trim()?.takeIf { it.isNotEmpty() } ?: "remote_stop"
        val outcome = releaseSessionLocked(h, RealtimeSessionPhase.STOPPED, reason, cancelTouches = false)
        return PluginCallResult.Ok(
            buildJsonObject {
                put("stopped", true)
                put("was_active", outcome.wasActive)
                put("released_slots", outcome.releasedSlots)
                put("lease_released", outcome.leaseReleased)
                put("reason", reason)
            },
        )
    }

    private suspend fun handleStatus(h: MobilePluginHost): PluginCallResult {
        val owner = h.arbiter.activeOwner(0)
        val stopped = h.safety.isStopped()
        return stateMutex.withLock {
            val session = activeSession
            val nowMs = h.clockMs()
            session?.evaluateExpiry(nowMs)
            PluginCallResult.Ok(
                buildJsonObject {
                    put("id", PLUGIN_ID)
                    put("version", VERSION)
                    put("active", session != null)
                    put("phase", (session?.phase ?: RealtimeSessionPhase.IDLE).wire)
                    put("owner_stopped", stopped)
                    session?.let {
                        put("session_id", it.config.sessionId)
                        put("package_name", it.config.packageName)
                        put("display_id", it.config.displayId)
                        put("seq", it.currentSeq)
                        put("active_touch_slots", it.activeTouchSlotCount)
                        put("fallback_active", it.fallbackActive)
                        it.activeIntent?.let { intent ->
                            put("intent_id", intent.intentId)
                            put("intent_ttl_rem_ms", if (it.fallbackActive) 0L else intent.remainingTtlMs(nowMs))
                        }
                    }
                    owner?.let { put("arbiter_owner", it) }
                    lastAbortCode?.let { put("last_abort_code", it) }
                    lastAbortReason?.let { put("last_abort_reason", it) }
                    put(
                        "allowed_packages",
                        buildJsonArray { allowedPackages.sorted().forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } },
                    )
                    put(
                        "ops",
                        buildJsonArray { OPERATIONS.sorted().forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } },
                    )
                },
            )
        }
    }

    // -- Safety & teardown helpers -----------------------------------------------------------

    private suspend fun checkRuntimeGuards(
        h: MobilePluginHost,
        visibleTexts: Iterable<String>,
    ): PluginCallResult.Error? {
        if (h.safety.isStopped()) {
            abortSessionLocked(h, RealtimeSessionPhase.STOPPED, RealtimeCanvasErrors.STOPPED, "Owner emergency stop is active", false)
            return PluginCallResult.Error(RealtimeCanvasErrors.STOPPED, "Owner emergency stop is active")
        }
        val place = h.signals.activePlace() ?: h.signals.currentPlace.value
        val sessionPkg = stateMutex.withLock { activeSession?.config?.packageName }
        val pkgToCheck = place?.packageName?.takeIf { it.isNotBlank() } ?: sessionPkg
        if (pkgToCheck != null) {
            val verdict = h.safety.checkAction(pkgToCheck, place?.activityName, visibleTexts)
            if (!verdict.allowed) {
                return verdictError(h, verdict)
            }
            if (sessionPkg != null && !AppScope.Allowlist(allowedPackages).allows(pkgToCheck)) {
                abortSessionLocked(
                    host = h,
                    nextPhase = RealtimeSessionPhase.STOPPED,
                    code = RealtimeCanvasErrors.NOT_ALLOWED,
                    reason = "Foreground package '$pkgToCheck' is outside the realtime-canvas allowlist",
                    cancelTouches = false,
                )
                return PluginCallResult.Error(
                    RealtimeCanvasErrors.NOT_ALLOWED,
                    "Foreground package '$pkgToCheck' is outside the realtime-canvas allowlist",
                )
            }
        }
        return null
    }

    private suspend fun checkForegroundSignal(
        h: MobilePluginHost,
        packageName: String,
        activityName: String?,
    ) {
        val hasSession = stateMutex.withLock { activeSession != null }
        if (!hasSession) return
        val verdict = h.safety.checkAction(packageName, activityName)
        if (!verdict.allowed) {
            val nextPhase = if (verdict.decision == SafetyDecision.HANDOFF_OWNER) {
                RealtimeSessionPhase.HANDOFF_PAUSED
            } else {
                RealtimeSessionPhase.STOPPED
            }
            val code = verdict.code ?: if (verdict.decision == SafetyDecision.HANDOFF_OWNER) {
                RealtimeCanvasErrors.HANDOFF
            } else {
                RealtimeCanvasErrors.NOT_ALLOWED
            }
            val reason = verdict.reason ?: "Blocked by safety kernel"
            abortSessionLocked(h, nextPhase, code, reason, cancelTouches = false)
            if (verdict.decision == SafetyDecision.HANDOFF_OWNER) {
                pushHandoffEvent(h, packageName, reason)
            }
        } else if (!AppScope.Allowlist(allowedPackages).allows(packageName)) {
            abortSessionLocked(
                host = h,
                nextPhase = RealtimeSessionPhase.STOPPED,
                code = RealtimeCanvasErrors.NOT_ALLOWED,
                reason = "Foreground switched to unapproved package '$packageName'",
                cancelTouches = false,
            )
        }
    }

    private suspend fun verdictError(
        h: MobilePluginHost,
        verdict: SafetyVerdict,
    ): PluginCallResult.Error {
        val isHandoff = verdict.decision == SafetyDecision.HANDOFF_OWNER
        val code = verdict.code ?: if (isHandoff) RealtimeCanvasErrors.HANDOFF else RealtimeCanvasErrors.NOT_ALLOWED
        val reason = verdict.reason ?: if (isHandoff) {
            "Payment or in-app purchase surface detected; handed off to owner"
        } else {
            "Blocked by safety kernel"
        }
        val nextPhase = if (isHandoff) RealtimeSessionPhase.HANDOFF_PAUSED else RealtimeSessionPhase.STOPPED
        abortSessionLocked(h, nextPhase, code, reason, cancelTouches = false)
        if (isHandoff) {
            val pkg = h.signals.activePlace()?.packageName ?: h.signals.currentPlace.value?.packageName
            pushHandoffEvent(h, pkg, reason)
        }
        return PluginCallResult.Error(code, reason)
    }

    private data class ReleaseOutcome(
        val wasActive: Boolean,
        val releasedSlots: Int,
        val leaseReleased: Boolean,
    )

    private suspend fun abortSessionLocked(
        host: MobilePluginHost,
        nextPhase: RealtimeSessionPhase,
        code: String,
        reason: String,
        cancelTouches: Boolean,
    ) {
        releaseSessionLocked(host, nextPhase, reason, cancelTouches)
        stateMutex.withLock {
            lastAbortCode = code
            lastAbortReason = reason
        }
    }

    private suspend fun releaseSessionLocked(
        host: MobilePluginHost,
        nextPhase: RealtimeSessionPhase,
        reason: String,
        cancelTouches: Boolean,
    ): ReleaseOutcome {
        val removed = stateMutex.withLock {
            val current = activeSession ?: return@withLock null
            val localReleased = current.transitionAndReleaseSlots(nextPhase, reason)
            activeSession = null
            Triple(current.leaseOwnerId, current.config.displayId, localReleased)
        } ?: return ReleaseOutcome(wasActive = false, releasedSlots = 0, leaseReleased = false)

        val (leaseOwnerId, displayId, localSlots) = removed
        var portSlots = 0
        val port = host.realtimeCanvas
        if (port != null) {
            portSlots = runCatching { port.releaseAllTouches(displayId, cancel = cancelTouches) }.getOrDefault(0)
            runCatching { port.stopSession(displayId) }
        }
        val leaseReleased = host.arbiter.releaseLease(leaseOwnerId, displayId)
        return ReleaseOutcome(
            wasActive = true,
            releasedSlots = maxOf(localSlots, portSlots),
            leaseReleased = leaseReleased,
        )
    }

    private suspend fun pushHandoffEvent(h: MobilePluginHost, packageName: String?, reason: String) {
        val push = h.eventPush ?: return
        runCatching {
            push.push(
                DeviceEventEnvelope(
                    pluginId = PLUGIN_ID,
                    kind = "realtime.handoff",
                    payload = buildJsonObject {
                        packageName?.let { put("packageName", it) }
                        put("code", RealtimeCanvasErrors.HANDOFF)
                        put("reason", reason)
                    },
                    createdAtMs = h.clockMs(),
                ),
            )
        }
    }

    companion object {
        const val PLUGIN_ID = "riffet.mobile.realtime-canvas"
        const val VERSION = "0.1.0"
        private const val LEASE_OWNER_PREFIX = "realtime-canvas"

        const val OP_START = "start"
        const val OP_SUMMARY = "summary"
        const val OP_INTENT = "intent"
        const val OP_STOP = "stop"
        const val OP_STATUS = "status"

        val OPERATIONS: Set<String> = setOf(
            OP_START,
            OP_SUMMARY,
            OP_INTENT,
            OP_STOP,
            OP_STATUS,
        )
    }
}
