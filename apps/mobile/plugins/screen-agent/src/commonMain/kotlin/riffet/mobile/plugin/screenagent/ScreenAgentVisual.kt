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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.io.encoding.Base64
import kotlin.uuid.Uuid
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Clock
import kotlin.time.TimeMark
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
    class Entry(
        val gray: GrayFrame, val place: ForegroundPlace?, val edge: Int, val captured: TimeMark,
        val width: Int, val height: Int,
    ) {
        // Serialize one capture through retirement, never the polling delay, upload or gesture.
        val sample = Mutex()
        val id = Base64.UrlSafe.encode(Uuid.random().toByteArray(), endIndex = 12)
    }

    // The last retired id is diagnostic only. Drop the pixels immediately on consumption.
    private class Slot {
        var current: Entry? = null
        var previous: Pair<String, PluginCallResult.Error>? = null
    }
    private val frames = LinkedHashMap<String, Slot>(16, 0.75f, true)

    suspend fun get(sessionId: String): GrayFrame? = lock.withLock { frames[sessionId]?.current?.gray }

    suspend fun lookup(sessionId: String, id: String): Entry? = lock.withLock {
        frames[sessionId]?.current?.takeIf { it.id == id && it.place != null }
    }

    suspend fun unavailable(sessionId: String, id: String): PluginCallResult.Error = lock.withLock {
        frames[sessionId]?.previous?.takeIf { it.first == id }?.second
            ?: PluginCallResult.Error("FRAME_UNKNOWN", "Unknown frame for this session. Observe again.")
    }

    suspend fun consume(
        sessionId: String, entry: Entry, failure: PluginCallResult.Error?, replacement: Entry? = null,
    ): Boolean = lock.withLock {
        val slot = frames[sessionId] ?: return@withLock false
        if (slot.current !== entry) return@withLock false
        slot.current = replacement
        slot.previous = entry.id to (failure?.takeIf { it.code == "FRAME_CHANGED" || it.code == "FRAME_EXPIRED" }
            ?: PluginCallResult.Error("FRAME_CONSUMED", "Frame already used. Check the result before deciding again."))
        true
    }

    private fun pendingSlot(sessionId: String, source: String): Slot? =
        frames[sessionId]?.takeIf { it.current == null && it.previous?.first == source }

    suspend fun pending(sessionId: String, source: String): Boolean = lock.withLock { pendingSlot(sessionId, source) != null }

    suspend fun put(
        sessionId: String, frame: GrayFrame, place: ForegroundPlace? = null, edge: Int = 0,
        captured: TimeMark = TimeSource.Monotonic.markNow(), consumedFrame: String? = null,
        width: Int = frame.width, height: Int = frame.height,
    ) = lock.withLock {
        val slot = if (consumedFrame == null) frames.getOrPut(sessionId) { Slot() }
            else pendingSlot(sessionId, consumedFrame) ?: return@withLock null
        slot.current?.takeIf { it.place != null }?.let {
            slot.previous = it.id to PluginCallResult.Error("FRAME_CHANGED", "A newer observation replaced this frame.")
        }
        val entry = Entry(frame, place, edge, captured, width, height)
        slot.current = entry
        while (frames.size > maxSessions) {
            val oldest = frames.entries.firstOrNull()?.key ?: break
            frames.remove(oldest)
        }
        entry.id
    }

    suspend fun contains(sessionId: String): Boolean = lock.withLock { frames[sessionId]?.current != null }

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

    suspend fun captureFrame(
        h: MobilePluginHost, ctx: PluginCallContext, expected: ForegroundPlace? = null, fixedBaseline: GrayFrame? = null,
        maxEdge: Int = ctx.args.vsInt("maxEdge")?.coerceIn(64, 4096) ?: DEFAULT_EDGE,
    ): PluginCallResult {
        val guard = guard(h)
        if (guard is VGuard.Reject) return guard.error
        val place = (guard as VGuard.Allow).place
        if (expected != null && place != expected) return changed()

        // Include acquisition, encoding, upload and the round trip in the age of a decision.
        val captured = TimeSource.Monotonic.markNow()
        val frame = h.vision.capture(maxEdge = maxEdge, includeJpeg = true, includeLuma = true)
            ?: return PluginCallResult.Error(ScreenAgentErrors.FAILED, "VisionPipe captured no frame")
        val after = guard(h)
        if (after is VGuard.Reject) return after.error
        if (place != (after as VGuard.Allow).place || frame.secure) return changed()
        if (fixedBaseline != null && (frame.luma?.width != fixedBaseline.width || frame.luma?.height != fixedBaseline.height)) {
            return changed()
        }
        return publishFrame(h, ctx, place, maxEdge, frame, captured, consumedFrame = fixedBaseline != null)
    }

    private suspend fun publishFrame(
        h: MobilePluginHost, ctx: PluginCallContext, place: ForegroundPlace?, maxEdge: Int,
        frame: CapturedFrame, captured: TimeMark, consumedFrame: Boolean,
    ): PluginCallResult {
        if (consumedFrame && (frame.jpegBytes?.isNotEmpty() != true || frame.luma == null)) {
            return PluginCallResult.Error(ScreenAgentErrors.FAILED, "Missing observation image")
        }
        val source = if (consumedFrame) ctx.args.vsStr("frameId") ?: return changed() else null
        val token = frame.luma?.let {
            baselines.put(ctx.sessionId, it, place, maxEdge, captured, source, frame.width, frame.height)
        }
        if (consumedFrame && token == null) return changed()
        return uploadFrame(h, ctx, place, frame, token)
    }

    private suspend fun uploadFrame(
        h: MobilePluginHost, ctx: PluginCallContext, place: ForegroundPlace?, frame: CapturedFrame, token: String?,
    ): PluginCallResult {
        val fileId = upload(h, ctx, frame, "frame")
        if (!isCurrent()) return expired()
        if (token != null && place != null && baselines.lookup(ctx.sessionId, token) == null) return changed()

        return PluginCallResult.Ok(
            buildJsonObject {
                put("fileId", fileId)
                if (token != null && place != null && fileId != null) {
                    put("frameId", token)
                    put("supportsFrameWait", true)
                    put("supportsDecisionWatch", true)
                    put("supportsReturnWait", true)
                    if (h.actuator.supportsGuardedTargets) put("supportsVisualRegion", true)
                    if (h.actuator.supportsGuardedTargets && h.actuator.supportsWebOrigin(place.packageName)) put("supportsWebOrigin", true)
                }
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

    private fun region(ctx: PluginCallContext, key: String = "roi"): RectNorm? {
        val raw = ctx.args[key] ?: return if (key == "roi") RectNorm.FULL else null
        return VisualGeometry.parseRect(raw)?.takeIf {
            it == it.clamp() && it.left < it.right && it.top < it.bottom
        }
    }

    // A button can change while still occupying less than 5% of the watched area.
    private fun contactArea(roi: RectNorm, point: PointNorm, gray: GrayFrame): RectNorm {
        val dx = CONTACT_RADIUS_CELLS * 1000 / gray.width
        val dy = CONTACT_RADIUS_CELLS * 1000 / gray.height
        return RectNorm(
            maxOf(roi.left, point.x - dx), maxOf(roi.top, point.y - dy),
            minOf(roi.right, point.x + dx), minOf(roi.bottom, point.y + dy),
        )
    }

    private class DecisionWatch(val rois: List<RectNorm>) {
        private val start = TimeSource.Monotonic.markNow()
        var samples = 0
        var firstMs: Long? = null
        var lastMs: Long? = null
        var match: Int? = null
        var hit: Pair<CapturedFrame, SessionBaselines.Entry>? = null

        fun record() {
            lastMs = start.elapsedNow().inWholeMilliseconds
            if (samples++ == 0) firstMs = lastMs
        }
    }

    /** Always compare against the frame the decision was based on, never against a rolling sample. */
    private suspend fun compareFrame(
        h: MobilePluginHost, session: String, base: SessionBaselines.Entry, roi: RectNorm,
        gesture: VisualGesture? = null, watch: DecisionWatch? = null,
        onCompared: (GrayFrame) -> Unit = {},
    ): PluginCallResult.Error? {
        if (baselines.lookup(session, base.id) !== base) return baselines.unavailable(session, base.id)
        if (base.captured.elapsedNow().inWholeMilliseconds >= DEFAULT_TIMEOUT_MS) return expired()
        val before = guard(h)
        if (before is VGuard.Reject) return before.error
        if ((before as VGuard.Allow).place != base.place) return changed()
        val captured = TimeSource.Monotonic.markNow()
        val current = h.vision.capture(maxEdge = base.edge, includeJpeg = watch != null, includeLuma = true)
        val after = guard(h)
        if (after is VGuard.Reject) return after.error
        if ((after as VGuard.Allow).place != base.place || current?.secure == true) return changed()
        val gray = current?.luma
        if (watch != null && (gray == null || current.jpegBytes?.isNotEmpty() != true)) return null
        if (gray == null || base.gray.width != gray.width || base.gray.height != gray.height) return changed()
        if (watch != null) {
            if (current.width != base.width || current.height != base.height) return changed()
            watch.record()
            val (ratio, index) = checkNotNull(diffRatioAgainst(base.gray, gray, watch.rois))
            if (ratio < DEFAULT_CHANGE_RATIO) return null
            watch.match = index
            watch.hit = current to SessionBaselines.Entry(gray, base.place, base.edge, captured, current.width, current.height)
            return changed()
        }
        onCompared(gray)
        fun differs(area: RectNorm) = FrameDiff.compare(base.gray, gray, area).changedRatio >= DEFAULT_CHANGE_RATIO
        if (differs(roi)) return changed()
        fun changedNear(point: PointNorm) = differs(contactArea(roi, point, gray))
        when (gesture) {
            is VisualGesture.Tap -> if (changedNear(gesture.point)) return changed()
            is VisualGesture.ArcDrag -> if (changedNear(gesture.from) || changedNear(gesture.to)) return changed()
            else -> Unit
        }
        return null
    }

    suspend fun watchFrame(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val id = ctx.args.vsStr("frameId") ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Missing frameId")
        val base = baselines.lookup(ctx.sessionId, id) ?: return baselines.unavailable(ctx.sessionId, id)
        val roi = region(ctx) ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid roi")
        val watch = if (ctx.args["decisionWatch"] == JsonPrimitive(true)) {
            val raw = ctx.args["rois"]
            val invalid = PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Expected 1 to 8 regions on the screen")
            if ("roi" in ctx.args || (raw != null && (raw !is JsonArray || raw.size !in 1..8))) return invalid
            val regions = raw?.map { item ->
                if (item !is JsonArray || item.size != 4 || item.any { it !is JsonPrimitive || it.isString }) return invalid
                VisualGeometry.parseRect(item)?.takeIf {
                    it == it.clamp() && it.left < it.right && it.top < it.bottom
                } ?: return invalid
            }
            DecisionWatch(regions ?: listOf(RectNorm.FULL))
        } else null
        val timeout = (ctx.args.vsLong("timeoutMs") ?: DEFAULT_TIMEOUT_MS).coerceIn(1L, DEFAULT_TIMEOUT_MS)
        var failure: PluginCallResult.Error? = null
        var retired = false
        withTimeoutOrNull(timeout) {
            while (failure == null) {
                base.sample.withLock {
                    val error = compareFrame(h, ctx.sessionId, base, roi, watch = watch)
                    // A cancellation racing a detected change must not resurrect the old decision.
                    if (error?.code == "FRAME_CHANGED") {
                        retired = withContext(NonCancellable) {
                            baselines.consume(ctx.sessionId, base, error, watch?.hit?.second)
                        }
                    }
                    failure = error
                }
                if (failure == null) delay(DEFAULT_POLL_MS)
            }
        }
        currentCoroutineContext().ensureActive()
        val hit = watch?.hit
        failure?.let {
            if (it.code != "FRAME_CHANGED") return it
            if (!retired) return baselines.unavailable(ctx.sessionId, id)
            if (watch != null && hit == null) return it
        }
        val shot = if (hit != null) {
            val token = hit.second.id
            if (baselines.lookup(ctx.sessionId, token) !== hit.second) return changed()
            val current = guard(h)
            if (current is VGuard.Reject) return current.error
            if ((current as VGuard.Allow).place != base.place) return changed()
            val result = uploadFrame(h, ctx, base.place, hit.first, token)
            if (result !is PluginCallResult.Ok) return result
            if ("frameId" !in result.data) return PluginCallResult.Error(ScreenAgentErrors.FAILED, "Missing observation frame")
            result.data
        } else null
        return PluginCallResult.Ok(buildJsonObject {
            put("changed", failure != null)
            put("timedOut", failure == null)
            if (watch != null) {
                put("samples", watch.samples)
                watch.firstMs?.let { put("firstSampleMs", it) }
                watch.lastMs?.let { put("lastSampleMs", it) }
                if ("rois" in ctx.args) watch.match?.let { put("matchedRoi", it) }
                shot?.forEach { (key, value) -> put(key, value) }
            }
        })
    }

    suspend fun actIfUnchanged(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val id = ctx.args.vsStr("frameId") ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Missing frameId")
        val base = baselines.lookup(ctx.sessionId, id) ?: return baselines.unavailable(ctx.sessionId, id)
        val roi = region(ctx) ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid roi")
        val observe = ctx.op != ScreenAgentPlugin.OP_ACT_IF_UNCHANGED
        val exitOnly = ctx.op == ScreenAgentPlugin.OP_EXIT_IF_UNCHANGED
        val entry = ctx.op == ScreenAgentPlugin.OP_ENTRY_IF_UNCHANGED
        val round = ctx.op == ScreenAgentPlugin.OP_ROUND_IF_UNCHANGED
        val restricted = exitOnly || entry || round
        fun label(key: String) = (ctx.args[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?.takeIf { it.isNotBlank() && it.length <= 64 }
        val entryLabel = label("entryLabel")
        val roundLabel = label("roundLabel")
        val pageLabel = label("pageLabel")
        val visual = if ("visualPackage" in ctx.args || "visualRegion" in ctx.args) {
            val pkg = (ctx.args["visualPackage"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            val area = region(ctx, "visualRegion")
            if ((!entry && !round) || area == null || pkg.isNullOrBlank() || roi != RectNorm.FULL) {
                return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Expected a full-frame check for a visual entry or round")
            }
            if (pkg != base.place?.packageName) {
                return PluginCallResult.Error(ScreenAgentErrors.HANDOFF, "The frame belongs to another app. Stop and return control to the owner.")
            }
            area
        } else null
        val validLabels = when {
            entry -> entryLabel != null && "roundLabel" !in ctx.args && "pageLabel" !in ctx.args
            round -> roundLabel != null && pageLabel != null && "entryLabel" !in ctx.args
            exitOnly -> "entryLabel" !in ctx.args && "roundLabel" !in ctx.args &&
                ("pageLabel" !in ctx.args || pageLabel != null)
            else -> "entryLabel" !in ctx.args && "roundLabel" !in ctx.args && "pageLabel" !in ctx.args
        }
        if (!validLabels) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Expected only the label required by this operation")
        }
        if (restricted && !h.actuator.supportsGuardedTargets) {
            return PluginCallResult.Error(ScreenAgentErrors.HANDOFF, "Host cannot verify this target. Ask the owner to take over.")
        }
        val webHost = if ("webHost" in ctx.args) {
            val host = (ctx.args["webHost"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (!restricted || host == null || host.length !in 1..253 || '.' !in host ||
                host.none { it in 'a'..'z' } || host.split('.').any { !DNS_LABEL.matches(it) }) {
                return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Expected a lowercase DNS host")
            }
            if (base.place == null || !h.actuator.supportsWebOrigin(base.place.packageName)) {
                return PluginCallResult.Error(ScreenAgentErrors.HANDOFF, "The browser origin cannot be verified")
            }
            host
        } else null
        val changeRoi = if (observe) {
            region(ctx, "changeRoi") ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid changeRoi")
        } else null
        fun duration(key: String, default: Long): Long? {
            if (!observe || key !in ctx.args) return default
            return ctx.args.vsLong(key)?.takeIf { it in 1L..DEFAULT_TIMEOUT_MS }
        }
        val age = duration("maxFrameAgeMs", DEFAULT_TIMEOUT_MS)
            ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid maxFrameAgeMs")
        val timeout = duration("timeoutMs", DEFAULT_SETTLE_MS)
            ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid timeoutMs")
        val expiresAt = base.captured + age.milliseconds
        val gesture = try {
            VisualGestureCodec.decodeGestures(ctx.args["gestures"]).singleOrNull()
        } catch (_: IllegalArgumentException) { null }
        if (restricted && (gesture !is VisualGesture.Tap || gesture != VisualGesture.Tap(gesture.point))) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Expected one ordinary tap without a label")
        }
        fun inside(p: PointNorm, area: RectNorm = roi) = p.x in area.left..area.right && p.y in area.top..area.bottom
        val returnArea = if ("waitForReturn" in ctx.args) {
            val area = region(ctx, "waitForReturn")
            if (gesture !is VisualGesture.Tap || area == null || !inside(gesture.point, area)) {
                return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "waitForReturn requires an observed tap inside the return area")
            }
            area
        } else null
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
                val refresh = observe && gesture is VisualGesture.Tap && ctx.args.vsBool("refreshOnChange") == true
                var before: GrayFrame? = null
                val failure = base.sample.withLock {
                    val error = if (expiresAt.hasPassedNow()) expired()
                        else compareFrame(h, ctx.sessionId, base, roi, gesture) { before = it }
                            ?: if (refresh && expiresAt.hasPassedNow()) expired() else null
                    if (!baselines.consume(ctx.sessionId, base, error)) return@controlGesture baselines.unavailable(ctx.sessionId, id)
                    error
                }
                if (failure != null) {
                    // Only refresh before dispatch. A window change never supplies a replacement.
                    val pixelsChanged = before != null && failure.code == "FRAME_CHANGED"
                    if (!refresh || (!pixelsChanged && failure.code != "FRAME_EXPIRED")) return@controlGesture failure
                    val fresh = captureFrame(h, ctx, base.place, base.gray, base.edge)
                    if (fresh !is PluginCallResult.Ok) return@controlGesture fresh
                    return@controlGesture PluginCallResult.Ok(buildJsonObject {
                        put("executed", 0)
                        put("actionError", failure.code)
                        fresh.data.forEach { (key, value) -> put(key, value) }
                    })
                }
                currentCoroutineContext().ensureActive()
                val place = base.place ?: return@controlGesture expired()
                val frame = GestureFrame(
                    place, expiresAt, exitOnly = exitOnly, entryLabel = entryLabel,
                    roundLabel = roundLabel, pageLabel = pageLabel, visualRegion = visual, webHost = webHost, isCurrent = isCurrent,
                )
                val report = runGestures(h, listOf(gesture), frame)
                report.abort?.let { return@controlGesture it }
                if (changeRoi == null) return@controlGesture PluginCallResult.Ok(buildJsonObject { put("executed", report.executed) })

                val verified = checkNotNull(before)
                val rois = if (returnArea != null) listOf(returnArea) else buildList {
                    add(changeRoi)
                    if (visual != null && gesture is VisualGesture.Tap &&
                        gesture.point.x in changeRoi.left..changeRoi.right && gesture.point.y in changeRoi.top..changeRoi.bottom) {
                        val contact = contactArea(changeRoi, gesture.point, verified)
                        if (contact != changeRoi) add(contact)
                    }
                }
                observeInput(h, ctx, place, base.edge, rois, timeout, verified, returnArea != null)
            }
        }
        return result
    }

    /** Once input succeeded, a failed readback must never look like permission to replay the gesture. */
    private suspend fun observeInput(
        h: MobilePluginHost, ctx: PluginCallContext, place: ForegroundPlace, edge: Int,
        rois: List<RectNorm>, timeout: Long, before: GrayFrame, waitForReturn: Boolean,
    ): PluginCallResult {
        val observation = try {
            awaitVisual(h, ctx, place, edge, rois, timeout, fixedBaseline = before, waitForReturn = waitForReturn)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            PluginCallResult.Error(ScreenAgentErrors.FAILED, "Observation failed after input")
        }
        if (observation is PluginCallResult.Error) {
            when (observation.code) {
                ScreenAgentErrors.STOPPED, ScreenAgentErrors.HANDOFF, ScreenAgentErrors.NOT_ALLOWED, "DEVICE_LOCKED" -> return observation
            }
        }
        return PluginCallResult.Ok(buildJsonObject {
            put("executed", 1)
            when (observation) {
                is PluginCallResult.Ok -> observation.data.forEach { (key, value) -> put(key, value) }
                is PluginCallResult.Error -> put("observationError", observation.code)
            }
        })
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

        val place = (guard as VGuard.Allow).place
        val base = if ("frameId" in ctx.args) {
            val id = (ctx.args["frameId"] as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotBlank() }?.content
                ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid frameId")
            val age = if ("maxFrameAgeMs" !in ctx.args) DEFAULT_TIMEOUT_MS else
                ctx.args.vsLong("maxFrameAgeMs")?.takeIf { it in 1L..DEFAULT_TIMEOUT_MS }
                    ?: return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "Invalid maxFrameAgeMs")
            val source = baselines.lookup(ctx.sessionId, id) ?: return baselines.unavailable(ctx.sessionId, id)
            val failure = when {
                source.place != place -> changed()
                source.captured.elapsedNow().inWholeMilliseconds >= age -> expired()
                else -> null
            }
            // Claim the reference before polling. A newer observation invalidates this wait's publication.
            if (!baselines.consume(ctx.sessionId, source, failure ?: changed())) return baselines.unavailable(ctx.sessionId, id)
            if (failure != null) return failure
            source
        } else null
        return awaitVisual(
            h, ctx, place, base?.edge ?: maxEdge, rois, timeoutMs,
            minChangeRatio, pollIntervalMs, stableAfterChangeMs, condition, fixedBaseline = base?.gray,
        )
    }

    private suspend fun awaitVisual(
        h: MobilePluginHost, ctx: PluginCallContext, place: ForegroundPlace?, maxEdge: Int, rois: List<RectNorm>,
        timeoutMs: Long, minChangeRatio: Double = DEFAULT_CHANGE_RATIO, pollIntervalMs: Long = DEFAULT_POLL_MS,
        stableAfterChangeMs: Long = DEFAULT_STABLE_MS, condition: LumaCondition? = null, fixedBaseline: GrayFrame? = null,
        waitForReturn: Boolean = false,
    ): PluginCallResult {
        val sessionId = ctx.sessionId
        val source = if (fixedBaseline != null) ctx.args.vsStr("frameId") ?: return changed() else null
        var baseline = fixedBaseline ?: baselines.get(sessionId)
        if (baseline == null) {
            baseline = h.vision.capture(maxEdge = maxEdge, includeJpeg = false, includeLuma = true)?.luma
            baseline?.let { baselines.put(sessionId, it) }
        }

        // For a fixed baseline, publish the actual observed sample. A second capture could miss a transient
        // result and would incur the Android screenshot interval a second time.
        var observed: Pair<CapturedFrame, TimeMark>? = null
        var changeRatio = 0.0
        var matchedRoi: Int? = null
        var meanLuma: Double? = null
        var departed = false
        var matched = false
        var abort: PluginCallResult.Error? = null

        withTimeoutOrNull(timeoutMs) {
            while (abort == null && !matched) {
                val pollGuard = guard(h)
                if (pollGuard is VGuard.Reject) {
                    abort = pollGuard.error
                    break
                }
                if (source != null && ((pollGuard as VGuard.Allow).place != place || !baselines.pending(sessionId, source))) {
                    abort = changed()
                    break
                }
                val captured = TimeSource.Monotonic.markNow()
                val frame = h.vision.capture(maxEdge = maxEdge, includeJpeg = fixedBaseline != null, includeLuma = true)
                val luma = frame?.luma
                if (fixedBaseline != null) {
                    val after = guard(h)
                    if (after is VGuard.Reject) {
                        abort = after.error
                        break
                    }
                    if ((after as VGuard.Allow).place != place || frame?.secure == true) {
                        abort = changed()
                        break
                    }
                    // A busy screenshot service can skip a sample while the correct window stays
                    // active. Keep the original deadline, and never publish an older sample.
                    if (frame == null) {
                        observed = null
                        delay(pollIntervalMs.coerceIn(50L, 3_000L))
                        continue
                    }
                    if (luma == null || luma.width != fixedBaseline.width || luma.height != fixedBaseline.height) {
                        abort = changed()
                        break
                    }
                    observed = frame to captured
                }
                if (luma != null) {
                    if (condition != null) {
                        val mean = condition.mean(luma)
                        meanLuma = mean
                        diffRatioAgainst(baseline, luma, rois)?.let { (best, idx) ->
                            changeRatio = best
                            if (idx >= 0) matchedRoi = idx
                        }
                        matched = condition.matchesMean(mean)
                    } else {
                        val diff = diffRatioAgainst(baseline, luma, rois)
                        if (diff != null) {
                            val (best, bestIndex) = diff
                            changeRatio = best
                            val different = best >= minChangeRatio
                            if (different) departed = true
                            matched = if (waitForReturn) departed && !different else different
                            matchedRoi = bestIndex.takeIf { !waitForReturn && it >= 0 && matched }
                        } else {
                            // Resolution changed (different maxEdge or display): adopt the new frame.
                            baseline = luma
                            baselines.put(sessionId, luma)
                        }
                    }
                }
                if (!matched) delay(pollIntervalMs.coerceIn(50L, 3_000L))
            }
        }

        abort?.let { return it }

        if (matched && fixedBaseline == null) {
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

        val sample = observed
        val shot = if (sample != null) {
            val current = guard(h)
            if (current is VGuard.Reject) return current.error
            if ((current as VGuard.Allow).place != place) return changed()
            publishFrame(h, ctx, place, maxEdge, sample.first, sample.second, consumedFrame = true)
        } else captureFrame(h, ctx, place, fixedBaseline, maxEdge)
        if (shot !is PluginCallResult.Ok) return shot
        if (fixedBaseline != null && "frameId" !in shot.data) {
            return PluginCallResult.Error(ScreenAgentErrors.FAILED, "Missing observation frame")
        }
        return PluginCallResult.Ok(
            buildJsonObject {
                put("changed", if (waitForReturn) departed else matched)
                put("timedOut", !matched)
                if (waitForReturn) {
                    put("departed", departed)
                    put("returned", matched)
                }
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
            isCurrent = isCurrent,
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
        private const val CONTACT_RADIUS_CELLS = 4
        private const val DEFAULT_CHANGE_RATIO = 0.05
        private const val DEFAULT_POLL_MS = 500L
        private const val DEFAULT_STABLE_MS = 500L
        private val DNS_LABEL = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
        private const val DEFAULT_TIMEOUT_MS = 30_000L
        private const val DEFAULT_SETTLE_MS = 2_000L
        private const val STABLE_WAIT_TIMEOUT_MS = 6_000L
    }
}
