package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.ForegroundPlace
import riffet.mobile.plugin.FrameDiff
import riffet.mobile.plugin.GestureFrame
import riffet.mobile.plugin.GesturePlanner
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import kotlinx.coroutines.delay
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlin.uuid.Uuid
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Clock
import kotlin.time.TimeSource
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * Per-session grayscale baselines for the visual ops, LRU-capped at [MAX_SESSIONS] so parallel
 * sessions never overwrite each other and stale sessions cannot grow the map without bound.
 */
internal class SessionBaselines(private val maxSessions: Int = MAX_SESSIONS) {
    private val lock = Mutex()
    // access-order LRU: a get refreshes recency.
    class Entry(val gray: GrayFrame, val place: ForegroundPlace?, val edge: Int) {
        val id = Uuid.random().toString()
        val captured = TimeSource.Monotonic.markNow()
    }
    private val frames = LinkedHashMap<String, Entry>(16, 0.75f, true)

    suspend fun get(sessionId: String): GrayFrame? = lock.withLock { frames[sessionId]?.gray }

    suspend fun lookup(sessionId: String, id: String): Entry? = lock.withLock {
        frames[sessionId]?.takeIf { it.id == id && it.place != null }
    }

    suspend fun consume(sessionId: String, entry: Entry): Boolean = lock.withLock {
        if (frames[sessionId] !== entry) return@withLock false
        frames.remove(sessionId)
        true
    }

    suspend fun put(sessionId: String, frame: GrayFrame, place: ForegroundPlace? = null, edge: Int = 0) = lock.withLock {
        val entry = Entry(frame, place, edge)
        frames[sessionId] = entry
        while (frames.size > maxSessions) {
            val oldest = frames.entries.firstOrNull()?.key ?: break
            frames.remove(oldest)
        }
        entry.id
    }

    suspend fun contains(sessionId: String): Boolean = lock.withLock { frames.containsKey(sessionId) }

    companion object {
        const val MAX_SESSIONS = 8
    }
}

/**
 * Generic visual/canvas ops (`capture_frame` / `wait_visual` / `act_gestures` / `status`) for
 * [ScreenAgentPlugin]. All domain logic lives here so the plugin's dispatch file stays under the
 * module line ratchet; nothing in this file names a vertical scenario.
 */
internal class ScreenAgentVisual(
    private val controlGesture: suspend (suspend () -> PluginCallResult) -> PluginCallResult,
    private val isCurrent: () -> Boolean,
) {
    private val baselines = SessionBaselines()

    // -- capture_frame -----------------------------------------------------------------------

    suspend fun captureFrame(h: MobilePluginHost, ctx: PluginCallContext, expected: ForegroundPlace? = null): PluginCallResult {
        val guard = guard(h)
        if (guard is VGuard.Reject) return guard.error
        val place = (guard as VGuard.Allow).place
        if (expected != null && place != expected) return changed()

        val maxEdge = ctx.args.vsInt("maxEdge")?.coerceIn(64, 4096) ?: DEFAULT_EDGE
        val frame = h.vision.capture(maxEdge = maxEdge, includeJpeg = true, includeLuma = true)
            ?: return PluginCallResult.Error(ScreenAgentErrors.FAILED, "VisionPipe captured no frame")
        val after = guard(h)
        if (after is VGuard.Reject) return after.error
        if (place != (after as VGuard.Allow).place || frame.secure) return changed()
        val token = frame.luma?.let { baselines.put(ctx.sessionId, it, place, maxEdge) }
        val fileId = upload(h, ctx, frame, "frame")
        if (!isCurrent()) return expired()

        return PluginCallResult.Ok(
            buildJsonObject {
                put("fileId", fileId)
                if (token != null && place != null && fileId != null) put("frameId", token)
                put("width", frame.width)
                put("height", frame.height)
                put("packageName", place?.packageName)
                put("activityName", place?.activityName)
                put("timestampMs", frame.timestampMs)
            },
        )
    }

    private fun expired() = PluginCallResult.Error("FRAME_EXPIRED", "Capture a fresh frame for this session")
    private fun changed() = PluginCallResult.Error("FRAME_CHANGED", "The screen changed; capture again before deciding")

    private fun region(ctx: PluginCallContext): RectNorm? {
        val raw = ctx.args["roi"] ?: return RectNorm.FULL
        return VisualGeometry.parseRect(raw)?.takeIf {
            it == it.clamp() && it.left < it.right && it.top < it.bottom
        }
    }

    /** Always compare against the frame the decision was based on, never against a rolling sample. */
    private suspend fun compareFrame(
        h: MobilePluginHost, session: String, base: SessionBaselines.Entry, roi: RectNorm,
    ): PluginCallResult.Error? {
        if (baselines.lookup(session, base.id) !== base || base.captured.elapsedNow().inWholeMilliseconds >= DEFAULT_TIMEOUT_MS) return expired()
        val before = guard(h)
        if (before is VGuard.Reject) return before.error
        if ((before as VGuard.Allow).place != base.place) return changed()
        val current = h.vision.capture(maxEdge = base.edge, includeJpeg = false, includeLuma = true)
        val after = guard(h)
        if (after is VGuard.Reject) return after.error
        val gray = current?.luma
        if (gray == null || current.secure || (after as VGuard.Allow).place != base.place) return changed()
        if (FrameDiff.compare(base.gray, gray, roi).changedRatio >= DEFAULT_CHANGE_RATIO) return changed()
        return null
    }

    suspend fun watchFrame(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val base = baselines.lookup(ctx.sessionId, ctx.args.vsStr("frameId") ?: return expired()) ?: return expired()
        val roi = region(ctx) ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid roi")
        val timeout = (ctx.args.vsLong("timeoutMs") ?: DEFAULT_TIMEOUT_MS).coerceIn(1L, DEFAULT_TIMEOUT_MS)
        val failure = withTimeoutOrNull(timeout) {
            var error = compareFrame(h, ctx.sessionId, base, roi)
            while (error == null) {
                delay(DEFAULT_POLL_MS)
                error = compareFrame(h, ctx.sessionId, base, roi)
            }
            error
        }
        if (failure != null) {
            if (failure.code != "FRAME_CHANGED") return failure
            if (!baselines.consume(ctx.sessionId, base)) return expired()
        }
        return PluginCallResult.Ok(buildJsonObject {
            put("changed", failure != null)
            put("timedOut", failure == null)
        })
    }

    suspend fun actIfUnchanged(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val base = baselines.lookup(ctx.sessionId, ctx.args.vsStr("frameId") ?: return expired()) ?: return expired()
        val roi = region(ctx) ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid roi")
        val gesture = try {
            VisualGestureCodec.decodeGestures(ctx.args["gestures"]).singleOrNull()
        } catch (_: IllegalArgumentException) { null }
        fun inside(p: PointNorm) = p.x in roi.left..roi.right && p.y in roi.top..roi.bottom
        val valid = when (gesture) {
            is VisualGesture.Tap -> inside(gesture.point) && gesture.holdMs in 1L..5000L
            is VisualGesture.ArcDrag -> inside(gesture.from) && inside(gesture.to) &&
                gesture.durationMs in 50L..3000L && gesture.stroke().points.all(::inside)
            else -> false
        }
        if (!valid || gesture == null) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Expected one tap or drag inside the observed region")
        }
        val (result, _) = h.arbiter.withExclusiveLease("screen-agent:${ctx.sessionId}", allowObstacleClear = false) {
            controlGesture {
                val failure = compareFrame(h, ctx.sessionId, base, roi)
                if (!baselines.consume(ctx.sessionId, base)) return@controlGesture expired()
                if (failure != null) return@controlGesture failure
                currentCoroutineContext().ensureActive()
                val frame = GestureFrame(
                    base.place ?: return@controlGesture expired(),
                    base.captured + DEFAULT_TIMEOUT_MS.milliseconds,
                    isCurrent,
                )
                val report = runGestures(h, listOf(gesture), frame)
                report.abort ?: PluginCallResult.Ok(buildJsonObject { put("executed", report.executed) })
            }
        }
        return result
    }

    // -- wait_visual -------------------------------------------------------------------------

    suspend fun waitVisual(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val guard = guard(h)
        if (guard is VGuard.Reject) return guard.error

        val maxEdge = ctx.args.vsInt("maxEdge")?.coerceIn(64, 4096) ?: DEFAULT_EDGE
        val rois = try {
            parseRois(ctx.args["rois"])
        } catch (e: IllegalArgumentException) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, e.message ?: "invalid rois")
        }
        val minChangeRatio = (ctx.args.vsDouble("minChangeRatio") ?: DEFAULT_CHANGE_RATIO)
            .coerceIn(0.0, 1.0)
        val pollIntervalMs = (ctx.args.vsLong("pollIntervalMs") ?: DEFAULT_POLL_MS)
        val stableAfterChangeMs = ctx.args.vsLong("stableAfterChangeMs") ?: DEFAULT_STABLE_MS
        val timeoutMs = (ctx.args.vsLong("timeoutMs") ?: DEFAULT_TIMEOUT_MS).coerceAtLeast(1L)
        val condition = try {
            LumaCondition.parse(ctx.args["lumaCondition"])
        } catch (e: IllegalArgumentException) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, e.message ?: "invalid lumaCondition")
        }

        val sessionId = ctx.sessionId
        var baseline = baselines.get(sessionId)
        if (baseline == null) {
            baseline = h.vision.capture(maxEdge = maxEdge, includeJpeg = false, includeLuma = true)?.luma
            baseline?.let { baselines.put(sessionId, it) }
        }

        var changeRatio = 0.0
        var matchedRoi: Int? = null
        var meanLuma: Double? = null
        var changed = false
        var abort: PluginCallResult.Error? = null

        withTimeoutOrNull(timeoutMs) {
            while (abort == null && !changed) {
                val pollGuard = guard(h)
                if (pollGuard is VGuard.Reject) {
                    abort = pollGuard.error
                    break
                }
                val frame = h.vision.capture(
                    maxEdge = maxEdge,
                    includeJpeg = false,
                    includeLuma = true,
                )
                val luma = frame?.luma
                if (luma != null) {
                    if (condition != null) {
                        val mean = condition.mean(luma)
                        meanLuma = mean
                        diffRatioAgainst(baseline, luma, rois)?.let { (best, idx) ->
                            changeRatio = best
                            if (idx >= 0) matchedRoi = idx
                        }
                        if (condition.matchesMean(mean)) changed = true
                    } else {
                        val base = baseline
                        if (base != null && base.width == luma.width && base.height == luma.height) {
                            var best = 0.0
                            var bestIndex = -1
                            rois.forEachIndexed { index, roi ->
                                val ratio = FrameDiff.compare(base, luma, roi).changedRatio
                                if (ratio > best) {
                                    best = ratio
                                    bestIndex = index
                                }
                            }
                            changeRatio = best
                            matchedRoi = bestIndex.takeIf { it >= 0 && best >= minChangeRatio }
                            if (best >= minChangeRatio) changed = true
                        } else {
                            // Resolution changed (different maxEdge or display): adopt the new frame.
                            baseline = luma
                            baselines.put(sessionId, luma)
                        }
                    }
                }
                if (!changed) delay(pollIntervalMs.coerceIn(50L, 3_000L))
            }
        }

        abort?.let { return it }

        if (changed) {
            if (condition == null) {
                val roi = matchedRoi?.let { rois.getOrNull(it) } ?: RectNorm.FULL
                h.vision.waitFrameStable(
                    roi = roi,
                    stableMs = stableAfterChangeMs.coerceIn(50L, 5_000L),
                    timeoutMs = STABLE_WAIT_TIMEOUT_MS,
                )
            } else if (stableAfterChangeMs > 0L) {
                delay(stableAfterChangeMs.coerceAtMost(2_000L))
            }
        }

        val shot = captureFrame(h, ctx, (guard as VGuard.Allow).place)
        if (shot !is PluginCallResult.Ok) return shot
        return PluginCallResult.Ok(
            buildJsonObject {
                put("changed", changed)
                put("timedOut", !changed)
                put("changeRatio", changeRatio)
                matchedRoi?.let { put("matchedRoi", it) }
                meanLuma?.let { put("meanLuma", it) }
                shot.data.forEach { (key, value) -> put(key, value) }
            },
        )
    }

    // -- act_gestures ------------------------------------------------------------------------

    suspend fun actGestures(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val initial = guard(h)
        if (initial is VGuard.Reject) return initial.error

        val origin = (initial as VGuard.Allow).place ?: return changed()
        // A batch has no pixel precondition, but every point must still land in its original window.
        val window = GestureFrame(
            origin,
            TimeSource.Monotonic.markNow() + (ctx.deadlineEpochMs - Clock.System.now().toEpochMilliseconds()).milliseconds,
            isCurrent,
        )
        val gestures = try {
            VisualGestureCodec.decodeGestures(ctx.args["gestures"])
        } catch (e: IllegalArgumentException) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, e.message ?: "invalid gestures")
        }
        val observeAfter = ctx.args.vsBool("observeAfter") ?: true
        val settleWire = ctx.args.vsStr("settleMode")
        val settleMode = when (settleWire) {
            null -> Settle.FRAME_STABLE
            "frame_stable" -> Settle.FRAME_STABLE
            "delay" -> Settle.DELAY
            "none" -> Settle.NONE
            else -> return PluginCallResult.Error(
                ScreenAgentErrors.INVALID_ARGUMENT,
                "settleMode must be one of frame_stable|delay|none, got '$settleWire'",
            )
        }
        val settleMs = ctx.args.vsLong("settleMs") ?: DEFAULT_SETTLE_MS
        val maxEdge = ctx.args.vsInt("maxEdge")?.coerceIn(64, 4096) ?: DEFAULT_EDGE
        val allowObstacleClearing = ctx.args.vsBool("allowObstacleClearing") ?: false

        val (report, _) = h.arbiter.withExclusiveLease(
            ownerId = "screen-agent:${ctx.sessionId}",
            allowObstacleClear = allowObstacleClearing,
        ) {
            controlGesture {
                val run = runGestures(h, gestures, window)
                run.abort ?: PluginCallResult.Ok(buildJsonObject {
                    put("executed", run.executed)
                    putJsonArray("results") { run.results.forEach { add(it) } }
                })
            }
        }
        if (report !is PluginCallResult.Ok) return report

        when (settleMode) {
            Settle.FRAME_STABLE -> h.vision.waitFrameStable(
                roi = RectNorm.FULL,
                timeoutMs = settleMs.coerceIn(100L, 15_000L),
            )
            Settle.DELAY -> delay(settleMs.coerceIn(0L, 10_000L))
            Settle.NONE -> Unit
        }

        var fileId: String? = null
        var width = 0
        var height = 0
        var timestampMs: Long? = null
        if (observeAfter) {
            checkGesture(h, window)?.let { return it }
            val frame = h.vision.capture(maxEdge = maxEdge, includeJpeg = true, includeLuma = true)
            if (frame != null) {
                checkGesture(h, window)?.let { return it }
                if (frame.secure) return changed()
                frame.luma?.let { baselines.put(ctx.sessionId, it) }
                fileId = upload(h, ctx, frame, "gestures")
                width = frame.width
                height = frame.height
                timestampMs = frame.timestampMs
            }
        }

        val place = h.signals.currentPlace.value
        return PluginCallResult.Ok(
            buildJsonObject {
                report.data.forEach { (key, value) -> put(key, value) }
                fileId?.let { put("fileId", it) }
                if (width > 0) put("width", width)
                if (height > 0) put("height", height)
                put("packageName", place?.packageName)
                put("activityName", place?.activityName)
                timestampMs?.let { put("timestampMs", it) }
            },
        )
    }

    private suspend fun runGestures(
        h: MobilePluginHost,
        gestures: List<VisualGesture>,
        frame: GestureFrame,
    ): GestureRun {
        val results = mutableListOf<JsonObject>()
        var executed = 0
        for ((index, gesture) in gestures.withIndex()) {
            val error = executeGesture(h, gesture, frame)
            if (error != null) {
                results += gestureResult(index, gesture, ok = false)
                return GestureRun(abort = error, executed = executed, results = results)
            }
            results += gestureResult(index, gesture, ok = true)
            executed++
        }
        return GestureRun(executed = executed, results = results)
    }

    private fun VisualGesture.ArcDrag.stroke() =
        GesturePlanner.arcDrag(from = from, to = to, arcHeight = arcHeight, durationMs = durationMs)

    private suspend fun checkGesture(h: MobilePluginHost, frame: GestureFrame, label: String? = null): PluginCallResult.Error? {
        currentCoroutineContext().ensureActive()
        val check = guard(h, targetLabel = label)
        if (check is VGuard.Reject) return check.error
        return frame.rejection((check as VGuard.Allow).place)?.let {
            PluginCallResult.Error(requireNotNull(it.code), requireNotNull(it.message))
        }
    }

    private suspend fun executeGesture(h: MobilePluginHost, gesture: VisualGesture, frame: GestureFrame): PluginCallResult.Error? {
        if (gesture !is VisualGesture.MultiTap) checkGesture(h, frame, gestureLabel(gesture))?.let { return it }
        when (gesture) {
            is VisualGesture.Tap -> {
                val result = h.actuator.perform(
                    ActuatorOp.TapPoint(
                        gesture.point.clamp(),
                        gesture.holdMs.coerceIn(1L, 5_000L),
                        gesture.label,
                        frame,
                    ),
                    settle = riffet.mobile.plugin.SettleMode.NONE,
                )
                if (!result.ok) {
                    return PluginCallResult.Error(
                        result.code ?: ScreenAgentErrors.FAILED,
                        result.message ?: "tap gesture failed",
                    )
                }
            }

            is VisualGesture.ArcDrag -> {
                val stroke = gesture.stroke()
                val result = h.actuator.perform(
                    ActuatorOp.DragStroke(stroke, gesture.label, frame),
                    settle = riffet.mobile.plugin.SettleMode.NONE,
                )
                if (!result.ok) {
                    return PluginCallResult.Error(
                        result.code ?: ScreenAgentErrors.FAILED,
                        result.message ?: "arc_drag gesture failed",
                    )
                }
            }

            is VisualGesture.MultiTap -> {
                for ((index, point) in gesture.points.withIndex()) {
                    if (index != 0) delay(gesture.tapDelayMs.coerceIn(0L, 2_000L))
                    val tap = VisualGesture.Tap(point, gesture.holdMs, gesture.label)
                    executeGesture(h, tap, frame)?.let { return it }
                }
            }

            is VisualGesture.WaitStable -> {
                val settled = h.vision.waitFrameStable(
                    roi = gesture.roi.clamp(),
                    timeoutMs = gesture.timeoutMs.coerceIn(0L, 30_000L),
                )
                if (settled == null) {
                    return PluginCallResult.Error(
                        ScreenAgentErrors.FAILED,
                        "wait_stable gesture produced no frame",
                    )
                }
            }
        }
        return null
    }

    // -- status ------------------------------------------------------------------------------

    suspend fun status(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val place = h.signals.currentPlace.value
        return PluginCallResult.Ok(
            buildJsonObject {
                put("id", ScreenAgentPlugin.PLUGIN_ID)
                putJsonArray("ops") {
                    ScreenAgentPlugin.OPERATIONS.sorted().forEach { add(JsonPrimitive(it)) }
                }
                put("hasBaseline", baselines.contains(ctx.sessionId))
                put("packageName", place?.packageName)
                put("activityName", place?.activityName)
            },
        )
    }

    // -- helpers -----------------------------------------------------------------------------

    private fun parseRois(raw: JsonElement?): List<RectNorm> {
        if (raw == null) return listOf(RectNorm.FULL)
        val array = raw as? JsonArray
            ?: throw IllegalArgumentException("rois must be an array of rectangles")
        if (array.isEmpty()) return listOf(RectNorm.FULL)
        return array.map { item ->
            VisualGeometry.parseRect(item)
                ?: throw IllegalArgumentException("each roi must be {left,top,right,bottom} or [l,t,r,b]")
        }
    }

    private fun diffRatioAgainst(
        baseline: GrayFrame?,
        luma: GrayFrame,
        rois: List<RectNorm>,
    ): Pair<Double, Int>? {
        if (baseline == null || baseline.width != luma.width || baseline.height != luma.height) return null
        var best = 0.0
        var bestIndex = -1
        rois.forEachIndexed { index, roi ->
            val ratio = FrameDiff.compare(baseline, luma, roi).changedRatio
            if (ratio > best) {
                best = ratio
                bestIndex = index
            }
        }
        return best to bestIndex
    }

    private suspend fun upload(
        h: MobilePluginHost,
        ctx: PluginCallContext,
        frame: CapturedFrame,
        prefix: String,
    ): String? {
        val bytes = frame.jpegBytes ?: return null
        if (!isCurrent()) return null
        return ctx.uploadFile(
            "screen-agent-$prefix-${frame.timestampMs}.jpg",
            "image/jpeg",
            bytes,
            frame.width,
            frame.height,
        )
    }

    private fun gestureLabel(gesture: VisualGesture): String? = when (gesture) {
        is VisualGesture.Tap -> gesture.label
        is VisualGesture.ArcDrag -> gesture.label
        is VisualGesture.MultiTap -> gesture.label
        is VisualGesture.WaitStable -> null
    }

    private fun gestureWireType(gesture: VisualGesture): String = when (gesture) {
        is VisualGesture.Tap -> "tap"
        is VisualGesture.ArcDrag -> "arc_drag"
        is VisualGesture.MultiTap -> "multi_tap"
        is VisualGesture.WaitStable -> "wait_stable"
    }

    private fun gestureResult(index: Int, gesture: VisualGesture, ok: Boolean): JsonObject =
        buildJsonObject {
            put("index", index)
            put("type", gestureWireType(gesture))
            put("ok", ok)
        }

    private enum class Settle { FRAME_STABLE, DELAY, NONE }

    private data class GestureRun(
        val abort: PluginCallResult.Error? = null,
        val executed: Int = 0,
        val results: List<JsonObject> = emptyList(),
    )

    private sealed interface VGuard {
        data class Allow(val place: ForegroundPlace?) : VGuard
        data class Reject(val error: PluginCallResult.Error) : VGuard
    }

    private fun guard(h: MobilePluginHost, targetLabel: String? = null): VGuard {
        if (!isCurrent()) return VGuard.Reject(PluginCallResult.Error(ScreenAgentErrors.NOT_ALLOWED, "Screen agent was disabled"))
        if (h.safety.isStopped()) {
            return VGuard.Reject(
                PluginCallResult.Error(ScreenAgentErrors.STOPPED, "Owner emergency stop is active"),
            )
        }
        if (h.signals.locked.value) return VGuard.Reject(PluginCallResult.Error("DEVICE_LOCKED", "The device is locked"))
        val place = h.signals.activePlace()
        val verdict = h.safety.checkAction(
            packageName = place?.packageName,
            activityName = place?.activityName,
            targetLabel = targetLabel,
        )
        if (!verdict.allowed) {
            return VGuard.Reject(
                PluginCallResult.Error(
                    verdict.code ?: ScreenAgentErrors.NOT_ALLOWED,
                    verdict.reason ?: "Safety gate denied the action",
                ),
            )
        }
        return VGuard.Allow(place)
    }

    companion object {
        private const val DEFAULT_EDGE = 1024
        private const val DEFAULT_CHANGE_RATIO = 0.05
        private const val DEFAULT_POLL_MS = 500L
        private const val DEFAULT_STABLE_MS = 500L
        private const val DEFAULT_TIMEOUT_MS = 30_000L
        private const val DEFAULT_SETTLE_MS = 2_000L
        private const val STABLE_WAIT_TIMEOUT_MS = 6_000L
    }
}
