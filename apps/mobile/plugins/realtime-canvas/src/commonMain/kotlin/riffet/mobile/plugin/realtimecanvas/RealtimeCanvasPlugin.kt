package riffet.mobile.plugin.realtimecanvas

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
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
import riffet.mobile.plugin.ForegroundPlace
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

    private class Activation(val host: MobilePluginHost) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        @Volatile var revoked = false
    }

    @Volatile
    private var activation: Activation? = null
    val isActive: Boolean get() = activation?.revoked == false

    // This lock serializes start, stop, frame callbacks and commands. The port must not wait on
    // a callback to finish its handshake or tear down its sockets.
    private val stateMutex = Mutex()
    private var activeSession: RealtimeCanvasState? = null
    private var lastAbort: Pair<String, PluginCallResult.Error>? = null

    fun setAllowedPackages(packages: Set<String>) {
        allowedPackages = packages.mapNotNull { it.trim().takeIf(String::isNotEmpty) }.toSet()
    }

    override suspend fun onActivate(host: MobilePluginHost) = stateMutex.withLock {
        deactivateLocked()
        val current = Activation(host)
        activation = current
        current.scope.launch {
            host.signals.signals.collect { signal ->
                if (signal is HostSignal.ContentChanged) return@collect
                stateMutex.withLock signalLock@{
                    if (activation !== current) return@signalLock
                    val session = activeSession ?: return@signalLock
                    when (signal) {
                        is HostSignal.EmergencyStopped -> abort(host, RealtimeCanvasErrors.STOPPED, signal.reason)
                        is HostSignal.UserTouch -> abort(host, RealtimeCanvasErrors.STOPPED, "Owner took control")
                        is HostSignal.ScreenLockChanged -> if (signal.locked) abort(host, RealtimeCanvasErrors.STOPPED, "Screen locked")
                        is HostSignal.ActivityChanged -> guard(host, session)
                    }
                }
            }
        }
        host.log("realtime-canvas activated")
    }

    // Block incoming work immediately while retaining the old host for lease cleanup, even when
    // the owner quickly re-enables the plugin before the lifecycle reconciliation job runs.
    fun revoke() {
        activation?.let {
            it.revoked = true
            it.scope.cancel()
        }
    }

    override suspend fun onDeactivate() = stateMutex.withLock { deactivateLocked() }

    private suspend fun deactivateLocked() {
        val old = activation ?: return
        revoke()
        release(old.host)
        activation = null
        if (lastAbort?.second !== RELEASE_UNCONFIRMED) lastAbort = null
    }

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val current = activation
        return stateMutex.withLock {
            if (current == null || current !== activation || current.revoked) {
                return@withLock PluginCallResult.Error(RealtimeCanvasErrors.FAILED, "Realtime canvas is disabled")
            }
            val h = current.host
            val session = activeSession
            if (session != null && session.config.sessionId != ctx.sessionId) {
                return@withLock PluginCallResult.Error(RealtimeCanvasErrors.BUSY, "Another controller owns this display")
            }
            if (ctx.op == OP_STOP) return@withLock handleStop(h, ctx)
            if (session != null) guard(h, session)?.let { return@withLock it }
            if (ctx.op == OP_STATUS) return@withLock handleStatus(h, ctx.sessionId)
            if (ctx.op == OP_START) return@withLock handleStart(h, ctx)
            if (session == null) {
                return@withLock lastAbort?.takeIf { it.first == ctx.sessionId }?.second
                    ?: PluginCallResult.Error(RealtimeCanvasErrors.NO_SESSION, "No active realtime canvas session")
            }
            when (ctx.op) {
                OP_SUMMARY -> handleSummary(h, session)
                OP_INTENT -> handleIntent(h, session, ctx)
                else -> PluginCallResult.Error(RealtimeCanvasErrors.INVALID_ARGUMENT, "Unsupported operation")
            }
        }
    }

    private suspend fun handleStart(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        if (activeSession != null) return PluginCallResult.Error(RealtimeCanvasErrors.BUSY, "Already running")
        val config = RealtimeSessionConfig.parse(ctx.sessionId, ctx.args).getOrElse {
            return PluginCallResult.Error(RealtimeCanvasErrors.INVALID_ARGUMENT, it.message ?: "Invalid start arguments")
        }
        val place = h.signals.activePlace()
        val owner = "$LEASE_OWNER_PREFIX:${ctx.sessionId}"
        val session = RealtimeCanvasState(config, owner, place?.windowId)
        guard(h, session, place)?.let { return it }
        val port = h.realtimeCanvas
        if (port == null || !port.available) {
            return PluginCallResult.Error(RealtimeCanvasErrors.FAILED, "Realtime transport is unavailable")
        }
        val acquired = withContext(NonCancellable) {
            h.arbiter.tryAcquireLease(owner, config.displayId, LeasePriority.FOREGROUND_EXCLUSIVE, allowObstacleClear = false)
        }
        if (!acquired) return PluginCallResult.Error(RealtimeCanvasErrors.BUSY, "The display is already in use")
        activeSession = session
        var ready = false
        try {
            currentCoroutineContext().ensureActive()
            val started = port.startSession(
                RealtimeCanvasSessionSpec(
                    sessionId = config.sessionId,
                    packageName = config.packageName,
                    width = config.width,
                    height = config.height,
                    fps = config.fps,
                    leaseMs = config.leaseMs,
                    displayId = config.displayId,
                    onFrame = { frame, submit ->
                        stateMutex.withLock {
                            if (activeSession !== session || guard(h, session) != null) return@withLock false
                            currentCoroutineContext().ensureActive()
                            submit(session.recordFrame(h.clockMs(), frame))
                            true
                        }
                    },
                    onFailure = {
                        stateMutex.withLock {
                            if (activeSession === session) {
                                try {
                                    guard(h, session)
                                } finally {
                                    if (activeSession === session) abort(h, RealtimeCanvasErrors.FAILED, "Realtime transport closed")
                                }
                            }
                        }
                    },
                ),
            )
            currentCoroutineContext().ensureActive()
            val nowMs = h.clockMs()
            if (!started || nowMs >= ctx.deadlineEpochMs) {
                return PluginCallResult.Error(RealtimeCanvasErrors.FAILED, "Realtime transport did not become ready in time")
            }
            guard(h, session)?.let { return it }
            lastAbort = null
            ready = true
            return PluginCallResult.Ok(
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
                    put("idle_timeout_ms", session.idleTimeoutMs)
                    put("seq", session.issueObservation(nowMs))
                    put("arbiter_owner", owner)
                },
            )
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            return PluginCallResult.Error(RealtimeCanvasErrors.FAILED, "Realtime transport failed to start")
        } finally {
            if (!ready) release(h)
        }
    }

    private fun handleSummary(h: MobilePluginHost, session: RealtimeCanvasState): PluginCallResult {
        val summary = session.buildSummary(h.clockMs())
        val bytes = summary.serializedByteSize()
        if (bytes > REALTIME_CANVAS_BUDGET_MAX_SUMMARY_BYTES) {
            return PluginCallResult.Error(RealtimeCanvasErrors.BUDGET_EXCEEDED, "Summary exceeds byte budget")
        }
        return PluginCallResult.Ok(buildJsonObject {
            put("summary", summary.toJsonObject())
            put("bytes", bytes)
        })
    }

    private fun handleIntent(h: MobilePluginHost, session: RealtimeCanvasState, ctx: PluginCallContext): PluginCallResult {
        val nowMs = h.clockMs()
        val intent = L1TacticalIntent.parse(ctx.args, nowMs).getOrElse {
            return PluginCallResult.Error(RealtimeCanvasErrors.INVALID_ARGUMENT, it.message ?: "Invalid intent")
        }
        if (nowMs >= ctx.deadlineEpochMs || !session.applyIntent(intent, nowMs)) {
            return PluginCallResult.Error(RealtimeCanvasErrors.STALE_INTENT, "Read a fresh summary and use a new intent_id")
        }
        return PluginCallResult.Ok(buildJsonObject {
            put("accepted", true)
            put("intent_id", intent.intentId)
            put("seq", session.currentSeq)
            put("based_on_seq", intent.basedOnSeq)
            put("mode", intent.mode)
            put("ttl_ms", intent.ttlMs)
            put("expires_at_ms", intent.expiresAtMs)
            put("fallback_on_expire", intent.fallbackOnExpire)
        })
    }

    private suspend fun handleStop(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val reason = ctx.args.stringField("reason")?.trim()?.takeIf { it.isNotEmpty() } ?: "remote_stop"
        val released = release(h)
        if (lastAbort?.first == ctx.sessionId && lastAbort?.second === RELEASE_UNCONFIRMED) return RELEASE_UNCONFIRMED
        return PluginCallResult.Ok(buildJsonObject {
            put("stopped", true)
            put("was_active", released != null)
            put("released_slots", released ?: 0)
            put("lease_released", released != null)
            put("reason", reason)
        })
    }

    private fun handleStatus(h: MobilePluginHost, sessionId: String): PluginCallResult {
        val session = activeSession
        val nowMs = h.clockMs()
        session?.evaluateExpiry(nowMs)
        return PluginCallResult.Ok(buildJsonObject {
            put("id", PLUGIN_ID)
            put("version", VERSION)
            put("active", session != null)
            put("phase", (if (session == null) RealtimeSessionPhase.IDLE else RealtimeSessionPhase.RUNNING).wire)
            put("owner_stopped", h.safety.isStopped())
            session?.let {
                put("session_id", it.config.sessionId)
                put("package_name", it.config.packageName)
                put("display_id", it.config.displayId)
                put("seq", it.currentSeq)
                put("active_touch_slots", it.activeTouchSlotCount)
                put("fallback_active", it.fallbackActive)
                put("arbiter_owner", it.leaseOwnerId)
                it.activeIntent?.let { intent ->
                    put("intent_id", intent.intentId)
                    put("intent_ttl_rem_ms", if (it.fallbackActive) 0L else intent.remainingTtlMs(nowMs))
                }
            }
            lastAbort?.takeIf { it.first == sessionId }?.second?.let {
                put("last_abort_code", it.code)
                put("last_abort_reason", it.message)
            }
            put("allowed_packages", buildJsonArray { allowedPackages.sorted().forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            put("ops", buildJsonArray { OPERATIONS.sorted().forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
        })
    }

    private suspend fun guard(
        h: MobilePluginHost,
        session: RealtimeCanvasState,
        place: ForegroundPlace? = h.signals.activePlace(),
    ): PluginCallResult.Error? {
        if (!isActive || h.safety.isStopped() || h.signals.locked.value) {
            return abort(h, RealtimeCanvasErrors.STOPPED, "Owner stopped control or locked the screen")
        }
        if (session.idle(h.clockMs())) {
            return abort(h, RealtimeCanvasErrors.NO_SESSION, "Realtime control expired due to inactivity")
        }
        val verdict = h.safety.checkAction(place?.packageName, place?.activityName)
        if (!verdict.allowed) {
            val handoff = verdict.decision == SafetyDecision.HANDOFF_OWNER
            val code = verdict.code ?: if (handoff) RealtimeCanvasErrors.HANDOFF else RealtimeCanvasErrors.NOT_ALLOWED
            val reason = verdict.reason ?: "Blocked by device policy"
            val error = abort(h, code, reason)
            if (handoff) pushHandoffEvent(h, place?.packageName, reason)
            return error
        }
        if (place == null || place.packageName != session.config.packageName || place.windowId != session.windowId ||
            place.displayId != session.config.displayId || place.packageName !in allowedPackages
        ) {
            return abort(h, RealtimeCanvasErrors.NOT_ALLOWED, "The approved foreground window is no longer active")
        }
        return null
    }

    private suspend fun abort(h: MobilePluginHost, code: String, reason: String): PluginCallResult.Error {
        val error = PluginCallResult.Error(code, reason)
        // A start may fail its second foreground check before it becomes a new live session.
        if (lastAbort?.second !== RELEASE_UNCONFIRMED) activeSession?.let { lastAbort = it.config.sessionId to error }
        release(h)
        return error
    }

    private suspend fun release(host: MobilePluginHost): Int? {
        val session = activeSession ?: return null
        activeSession = null
        return withContext(NonCancellable) {
            val port = host.realtimeCanvas
            val displayId = session.config.displayId
            val released = runCatching { port?.releaseAllTouches(displayId, cancel = true) }.getOrNull()
            val closed = runCatching { port?.stopSession(displayId) }.isSuccess
            val leaseReleased = host.arbiter.releaseLease(session.leaseOwnerId, displayId)
            // A repeated stop cannot turn a missing FINISH acknowledgement into success.
            // Keep the owner's failure across automatic aborts until a new start succeeds.
            if (released == null || !closed || !leaseReleased) {
                lastAbort = session.config.sessionId to RELEASE_UNCONFIRMED
                null
            } else released
        }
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
        const val VERSION = "0.2.0"
        private const val LEASE_OWNER_PREFIX = "realtime-canvas"
        private val RELEASE_UNCONFIRMED =
            PluginCallResult.Error(RealtimeCanvasErrors.FAILED, "Could not confirm realtime input release")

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
