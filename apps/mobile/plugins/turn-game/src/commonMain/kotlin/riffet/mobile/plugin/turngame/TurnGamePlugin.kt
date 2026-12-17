package riffet.mobile.plugin.turngame

import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.AppScope
import riffet.mobile.plugin.CapturedFrame
import riffet.mobile.plugin.FrameDiff
import riffet.mobile.plugin.GesturePlanner
import riffet.mobile.plugin.GrayFrame
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.SettleMode
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Error codes shared with the host safety vocabulary (see prompts/screen-error catalog). */
object TurnGameErrors {
    const val NOT_ALLOWED = "DEVICE_NOT_ALLOWED"
    const val HANDOFF = "DEVICE_HANDOFF_REQUIRED"
    const val STOPPED = "DEVICE_STOPPED"
    const val FAILED = "DEVICE_FAILED"
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    const val PROFILE_NOT_FOUND = "PROFILE_NOT_FOUND"
}

/**
 * Turn-based card-game benchmark plugin (Hearthstone / Mahjong / Dou Dizhu).
 *
 * Security model (docs/MOBILE-PLUGINS.md §2.5):
 * - The manifest scope is an owner-local allowlist that starts **empty**; remote ops can never
 *   approve a package — only [setApprovedPackages] (called from the on-device owner UI) does, and
 *   it persists through [MobilePluginHost.storage].
 * - Every `observe_board` / `wait_turn` / `play` re-reads the foreground place and runs the host
 *   [riffet.mobile.plugin.SafetyGate] plus the local allowlist before touching the screen.
 * - `play` runs the whole gesture sequence inside an exclusive arbiter lease with obstacle
 *   clearing disabled, re-checking stop + safety before every semantic action.
 */
class TurnGamePlugin : MobilePlugin {
    override val manifest: MobilePluginManifest
        get() = MobilePluginManifest(
            id = PLUGIN_ID,
            name = "Turn-based Card Games",
            version = VERSION,
            defaultEnabled = false,
            permissions = setOf(
                HostPermission.EVENTS_READ,
                HostPermission.VISION_CAPTURE,
                HostPermission.ACT_GESTURE,
                HostPermission.APP_LAUNCH,
                HostPermission.SERVER_BRIDGE,
                HostPermission.STORAGE,
            ),
            appScope = AppScope.Allowlist(approvedPackages.toSet()),
            ops = OPERATIONS,
        )

    private var host: MobilePluginHost? = null
    private var storage: riffet.mobile.plugin.PluginStorage? = null

    /** Owner-approved game packages. Empty until the owner approves one on the device. */
    private val approvedPackages: MutableSet<String> = mutableSetOf()

    /** Custom/overridden profiles keyed by [GameProfile.id], persisted in host storage. */
    private val customProfiles: MutableMap<String, GameProfile> = mutableMapOf()

    /** Baseline grayscale frame captured by the last `observe_board`, used by `wait_turn`. */
    private var baseline: GrayFrame? = null

    /** Attaches host-isolated persistence early so local settings UI can view/edit approved games before activation. */
    fun attachStorage(storage: riffet.mobile.plugin.PluginStorage) {
        this.storage = storage
        approvedPackages.clear()
        loadApprovedPackagesFrom(storage)
    }

    // -- lifecycle ---------------------------------------------------------------------------

    override suspend fun onActivate(host: MobilePluginHost) {
        this.host = host
        this.storage = host.storage
        customProfiles.clear()
        baseline = null
        // Merge persisted approvals with any set via setApprovedPackages() before activation;
        // approval is additive and the setter already replaced the in-memory set.
        loadApprovedPackagesFrom(host.storage)
        loadCustomProfiles()
        host.log("turn-game activated: ${approvedPackages.size} owner-approved package(s)")
    }

    override suspend fun onDeactivate() {
        baseline = null
        host = null
    }

    /**
     * Owner-only approval entry point (wired to the on-device settings UI, never to a remote op).
     * Persists the set in the host's per-plugin storage so it survives restarts.
     */
    fun setApprovedPackages(packages: Set<String>) {
        val normalized = packages.mapNotNull { it.trim().takeIf(String::isNotEmpty) }.toSet()
        approvedPackages.clear()
        approvedPackages.addAll(normalized)
        (host?.storage ?: storage)?.putString(KEY_APPROVED_PACKAGES, PluginJson.encodeToString(normalized))
    }

    fun getApprovedPackages(): Set<String> = approvedPackages.toSet()

    // -- remote dispatch ---------------------------------------------------------------------

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val h = host ?: return PluginCallResult.Error(
            TurnGameErrors.FAILED,
            "turn-game is not activated",
        )
        return when (ctx.op) {
            OP_PROFILES_LIST -> profilesList()
            OP_PROFILES_UPSERT -> profilesUpsert(h, ctx.args)
            OP_OBSERVE_BOARD -> observeBoard(h, ctx)
            OP_WAIT_TURN -> waitTurn(h, ctx)
            OP_PLAY -> play(h, ctx)
            OP_STATUS -> status()
            else -> PluginCallResult.Error(
                TurnGameErrors.FAILED,
                "Operation '${ctx.op}' is not supported by $PLUGIN_ID",
            )
        }
    }

    // -- profiles ----------------------------------------------------------------------------

    private fun profilesList(): PluginCallResult = PluginCallResult.Ok(
        buildJsonObject {
            put("profiles", JsonArray(allProfiles().map { PluginJson.encodeToJsonElement(GameProfile.serializer(), it) }))
        },
    )

    private fun profilesUpsert(h: MobilePluginHost, args: JsonObject): PluginCallResult {
        val element = args["profile"] ?: args
        val profile = try {
            PluginJson.decodeFromJsonElement(GameProfile.serializer(), element)
        } catch (e: IllegalArgumentException) {
            return PluginCallResult.Error(TurnGameErrors.INVALID_ARGUMENT, e.message ?: "invalid profile")
        } catch (e: Exception) {
            return PluginCallResult.Error(TurnGameErrors.INVALID_ARGUMENT, e.message ?: "invalid profile")
        }
        customProfiles[profile.id] = profile
        h.storage.putString(KEY_PROFILE_PREFIX + profile.id, PluginJson.encodeToString(profile))
        h.log("turn-game profile upserted: ${profile.id} (${profile.packageNames.joinToString()})")
        return PluginCallResult.Ok(
            buildJsonObject {
                put("profileId", profile.id)
                put("saved", true)
            },
        )
    }

    private fun status(): PluginCallResult = PluginCallResult.Ok(
        buildJsonObject {
            put("id", PLUGIN_ID)
            putJsonArray("approvedPackages") {
                approvedPackages.sorted().forEach { add(JsonPrimitive(it)) }
            }
            putJsonArray("profiles") {
                (GameProfiles.BUILT_IN.map { it.id } + customProfiles.keys).distinct().sorted()
                    .forEach { add(JsonPrimitive(it)) }
            }
            put("hasBaseline", baseline != null)
            val place = host?.signals?.currentPlace?.value
            put("packageName", place?.packageName)
            put("activityName", place?.activityName)
        },
    )

    // -- observe_board -----------------------------------------------------------------------

    private suspend fun observeBoard(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val guard = evaluateGuard(h)
        if (guard is Guard.Reject) return guard.error
        val place = (guard as Guard.Allow).place

        val maxEdge = ctx.args.int("maxEdge")?.coerceIn(64, 4096) ?: 1024
        val profileId = ctx.args.str("profileId")
        val profile = resolveProfile(profileId, place.packageName)
            ?: return PluginCallResult.Error(
                TurnGameErrors.PROFILE_NOT_FOUND,
                "Unknown profileId '$profileId'",
            )

        val frame = h.vision.capture(maxEdge = maxEdge, includeJpeg = true, includeLuma = true)
            ?: return PluginCallResult.Error(TurnGameErrors.FAILED, "VisionPipe captured no frame")
        frame.luma?.let { baseline = it }

        val fileId = uploadFrame(ctx, frame, "board")
        return PluginCallResult.Ok(
            buildJsonObject {
                put("fileId", fileId)
                put("width", frame.width)
                put("height", frame.height)
                put("packageName", place.packageName)
                put("activityName", place.activityName)
                put("profileId", profile.id)
                putProfileGeometry(profile)
                put("timestampMs", frame.timestampMs)
            },
        )
    }

    // -- wait_turn ---------------------------------------------------------------------------

    private suspend fun waitTurn(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val guard = evaluateGuard(h)
        if (guard is Guard.Reject) return guard.error
        val place = (guard as Guard.Allow).place

        val profileId = ctx.args.str("profileId")
        val profile = resolveProfile(profileId, place.packageName)
            ?: return PluginCallResult.Error(
                TurnGameErrors.PROFILE_NOT_FOUND,
                "Unknown profileId '$profileId'",
            )

        val explicitRois = ctx.args["rois"]?.let { CardActionCodec.parseRectList(it) }
        val rois = explicitRois?.takeIf { it.isNotEmpty() }
            ?: profile.turnWatchRois.ifEmpty { listOf(RectNorm.FULL) }
        val minChangeRatio = ctx.args.double("minChangeRatio") ?: profile.minChangeRatio
        val pollIntervalMs = ctx.args.long("pollIntervalMs") ?: 500L
        val stableAfterChangeMs = ctx.args.long("stableAfterChangeMs") ?: 500L
        val timeoutMs = ctx.args.long("timeoutMs") ?: 30_000L

        val lumaCondition = try {
            LumaCondition.parse(
                ctx.args["lumaCondition"],
                profile.turnButtonRoi ?: rois.firstOrNull() ?: RectNorm.FULL,
            )
        } catch (e: IllegalArgumentException) {
            return PluginCallResult.Error(TurnGameErrors.INVALID_ARGUMENT, e.message ?: "invalid lumaCondition")
        }
        if (lumaCondition != null) {
            return waitTurnByLuma(
                h = h,
                ctx = ctx,
                profile = profile,
                condition = lumaCondition,
                rois = rois,
                baseline = baseline,
                pollIntervalMs = pollIntervalMs,
                stableAfterChangeMs = stableAfterChangeMs,
                timeoutMs = timeoutMs,
            )
        }

        val outcome = h.vision.waitRoiChange(
            baseline = baseline,
            rois = rois,
            minChangedRatio = minChangeRatio,
            stableAfterChangeMs = stableAfterChangeMs,
            pollIntervalMs = pollIntervalMs,
            timeoutMs = timeoutMs,
        )

        val fileId = outcome.frame?.let { uploadFrame(ctx, it, "turn") }
        return PluginCallResult.Ok(
            buildJsonObject {
                put("changed", outcome.changed)
                put("triggeredRoiIndex", outcome.triggeredRoiIndex)
                put("diffRatio", outcome.diffRatio)
                put("fileId", fileId)
                put("elapsedMs", outcome.elapsedMs)
                put("timedOut", outcome.timedOut)
                putProfileGeometry(profile)
            },
        )
    }

    /**
     * Deterministic turn wait driven by ROI mean luma ([LumaCondition]). Polls luma-only frames
     * (no JPEG cost) and keeps reporting the baseline change ratio for the same ROI list, so the
     * result shape stays compatible with [VisionPipe.waitRoiChange]. The whole loop is bounded by
     * [withTimeoutOrNull] so virtual test time and real deadlines behave identically.
     */
    private suspend fun waitTurnByLuma(
        h: MobilePluginHost,
        ctx: PluginCallContext,
        profile: GameProfile,
        condition: LumaCondition,
        rois: List<RectNorm>,
        baseline: GrayFrame?,
        pollIntervalMs: Long,
        stableAfterChangeMs: Long,
        timeoutMs: Long,
    ): PluginCallResult {
        val startMs = h.clockMs()
        var lastMean = 0.0
        var lastDiffRatio = 0.0
        var triggeredRoiIndex = -1
        var matched = false
        var stopped = false

        withTimeoutOrNull(timeoutMs.coerceAtLeast(1L)) {
            while (true) {
                if (h.safety.isStopped()) {
                    stopped = true
                    break
                }
                val frame = h.vision.capture(maxEdge = 1024, includeJpeg = false, includeLuma = true)
                val luma = frame?.luma
                if (frame != null && luma != null) {
                    lastMean = condition.mean(luma)
                    // Coexist with the change signal: report the strongest ROI diff vs baseline.
                    if (baseline != null && baseline.width == luma.width && baseline.height == luma.height) {
                        var bestRatio = 0.0
                        rois.forEachIndexed { index, roi ->
                            val ratio = FrameDiff.compare(baseline, luma, roi).changedRatio
                            if (ratio > bestRatio) {
                                bestRatio = ratio
                                triggeredRoiIndex = index
                            }
                        }
                        lastDiffRatio = bestRatio
                    }
                    if (condition.matchesMean(lastMean)) {
                        matched = true
                        break
                    }
                }
                delay(pollIntervalMs.coerceIn(50L, 3_000L))
            }
        }

        if (stopped) {
            return PluginCallResult.Error(TurnGameErrors.STOPPED, "Owner emergency stop is active")
        }
        if (matched && stableAfterChangeMs > 0L) delay(stableAfterChangeMs.coerceAtMost(2_000L))

        val elapsedMs = (h.clockMs() - startMs).coerceAtLeast(0L)
        val shot = h.vision.capture(maxEdge = 1024, includeJpeg = true, includeLuma = true)
        val fileId = shot?.let { uploadFrame(ctx, it, "turn") }
        return PluginCallResult.Ok(
            buildJsonObject {
                put("changed", matched)
                put("lumaMatched", matched)
                put("lumaMean", lastMean)
                put("lumaMode", condition.mode)
                put("lumaThreshold", condition.threshold)
                put("triggeredRoiIndex", triggeredRoiIndex)
                put("diffRatio", lastDiffRatio)
                put("fileId", fileId)
                put("elapsedMs", elapsedMs)
                put("timedOut", !matched)
                putProfileGeometry(profile)
            },
        )
    }

    // -- play --------------------------------------------------------------------------------

    private suspend fun play(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val initialGuard = evaluateGuard(h)
        if (initialGuard is Guard.Reject) return initialGuard.error
        val place = (initialGuard as Guard.Allow).place

        val actions = try {
            CardActionCodec.decodeActions(ctx.args["actions"])
        } catch (e: IllegalArgumentException) {
            return PluginCallResult.Error(TurnGameErrors.INVALID_ARGUMENT, e.message ?: "invalid actions")
        }
        if (actions.isEmpty()) {
            return PluginCallResult.Error(TurnGameErrors.INVALID_ARGUMENT, "actions must not be empty")
        }

        val settleWire = ctx.args.str("settleMode")
        val settleMode = when (settleWire) {
            null -> SettleMode.FRAME_STABLE
            SettleMode.FRAME_STABLE.wire -> SettleMode.FRAME_STABLE
            SettleMode.DELAY.wire -> SettleMode.DELAY
            SettleMode.NONE.wire -> SettleMode.NONE
            else -> return PluginCallResult.Error(
                TurnGameErrors.INVALID_ARGUMENT,
                "settleMode must be one of frame_stable|delay|none, got '$settleWire'",
            )
        }
        val observeAfter = ctx.args.boolean("observeAfter") ?: true
        val profile = resolveProfile(ctx.args.str("profileId"), place.packageName)
        val settleTimeoutMs = ctx.args.long("settleTimeoutMs") ?: profile?.defaultSettleMs ?: 2_000L

        val ownerId = manifest.id
        // The whole sequence (including settle + result capture) holds the exclusive lease so no
        // background reflex rule can interleave taps with the card animation.
        val (report, interventions) = h.arbiter.withExclusiveLease(
            ownerId = ownerId,
            allowObstacleClear = false,
        ) {
            runPlaySequence(h, ctx, actions, settleMode, settleTimeoutMs, observeAfter)
        }

        if (report.abort != null) return report.abort
        return PluginCallResult.Ok(
            buildJsonObject {
                put("ok", true)
                put("executed", report.executed)
                put("settleMode", settleMode.wire)
                put("observeAfter", observeAfter)
                put("fileId", report.fileId)
                put("width", report.width)
                put("height", report.height)
                profile?.let { putProfileGeometry(it) }
                putJsonArray("interventions") {
                    interventions.forEach { add(JsonPrimitive(it)) }
                }
            },
        )
    }

    private suspend fun runPlaySequence(
        h: MobilePluginHost,
        ctx: PluginCallContext,
        actions: List<CardAction>,
        settleMode: SettleMode,
        settleTimeoutMs: Long,
        observeAfter: Boolean,
    ): PlayReport {
        var executed = 0
        for (action in actions) {
            // Second gate before every semantic action: emergency stop + live foreground/safety.
            val reject = evaluateGuard(h)
            if (reject is Guard.Reject) {
                return PlayReport(abort = reject.error, executed = executed)
            }
            val actionError = executeAction(h, action)
            if (actionError != null) {
                return PlayReport(abort = actionError, executed = executed)
            }
            executed++
        }

        var settledFrame: CapturedFrame? = null
        when (settleMode) {
            SettleMode.FRAME_STABLE -> {
                settledFrame = h.vision.waitFrameStable(
                    roi = RectNorm.FULL,
                    timeoutMs = settleTimeoutMs,
                )
            }
            SettleMode.DELAY -> {
                delay(settleTimeoutMs)
                settledFrame = h.vision.capture(maxEdge = 1024, includeJpeg = true, includeLuma = true)
            }
            SettleMode.NONE -> Unit
            SettleMode.A11Y_QUIET -> {
                // Turn-game surfaces are Canvas/Unity; frame stability is the meaningful wait.
                settledFrame = h.vision.waitFrameStable(roi = RectNorm.FULL, timeoutMs = settleTimeoutMs)
            }
        }

        var fileId: String? = null
        var width = 0
        var height = 0
        if (observeAfter) {
            val frame = settledFrame?.takeIf { it.jpegBytes != null }
                ?: h.vision.capture(maxEdge = 1024, includeJpeg = true, includeLuma = true)
            if (frame != null) {
                fileId = uploadFrame(ctx, frame, "result")
                width = frame.width
                height = frame.height
            }
        }
        return PlayReport(executed = executed, fileId = fileId, width = width, height = height)
    }

    private suspend fun executeAction(h: MobilePluginHost, action: CardAction): PluginCallResult.Error? {
        when (action) {
            is CardAction.Tap -> {
                val result = h.actuator.perform(
                    ActuatorOp.TapPoint(action.point.clamp(), action.holdMs, action.label),
                    settle = SettleMode.NONE,
                )
                if (!result.ok) {
                    return PluginCallResult.Error(
                        result.code ?: TurnGameErrors.FAILED,
                        result.message ?: "tap action failed",
                    )
                }
            }

            is CardAction.DragCard -> {
                val stroke = GesturePlanner.arcDrag(
                    from = action.from,
                    to = action.to,
                    arcHeight = action.arcHeight,
                    durationMs = action.durationMs,
                )
                val result = h.actuator.perform(
                    ActuatorOp.DragStroke(stroke, action.label),
                    settle = SettleMode.NONE,
                )
                if (!result.ok) {
                    return PluginCallResult.Error(
                        result.code ?: TurnGameErrors.FAILED,
                        result.message ?: "drag action failed",
                    )
                }
            }

            is CardAction.SelectAndPlay -> {
                for (cardPoint in action.cardPoints) {
                    val result = h.actuator.perform(
                        ActuatorOp.TapPoint(cardPoint.clamp(), 50L, action.label),
                        settle = SettleMode.NONE,
                    )
                    if (!result.ok) {
                        return PluginCallResult.Error(
                            result.code ?: TurnGameErrors.FAILED,
                            result.message ?: "card select failed",
                        )
                    }
                    delay(action.tapDelayMs)
                }
                val confirm = h.actuator.perform(
                    ActuatorOp.TapPoint(action.confirmPoint.clamp(), 50L, action.label),
                    settle = SettleMode.NONE,
                )
                if (!confirm.ok) {
                    return PluginCallResult.Error(
                        confirm.code ?: TurnGameErrors.FAILED,
                        confirm.message ?: "confirm play failed",
                    )
                }
            }

            is CardAction.WaitStable -> {
                h.vision.waitFrameStable(roi = action.roi.clamp(), timeoutMs = action.timeoutMs)
            }
        }
        return null
    }

    // -- safety / scope ----------------------------------------------------------------------

    private sealed interface Guard {
        data class Allow(val place: riffet.mobile.plugin.ForegroundPlace) : Guard
        data class Reject(val error: PluginCallResult.Error) : Guard
    }

    /**
     * Live guard for every mutating/observing op. Order: owner emergency stop → host safety kernel
     * (device BLOCK + anti-IAP fuse) → owner-local game allowlist.
     */
    private fun evaluateGuard(h: MobilePluginHost): Guard {
        if (h.safety.isStopped()) {
            return Guard.Reject(
                PluginCallResult.Error(TurnGameErrors.STOPPED, "Owner emergency stop is active"),
            )
        }
        val place = h.signals.currentPlace.value
        val verdict = h.safety.checkAction(place?.packageName, place?.activityName)
        if (!verdict.allowed) {
            return Guard.Reject(
                PluginCallResult.Error(
                    verdict.code ?: TurnGameErrors.NOT_ALLOWED,
                    verdict.reason ?: "Safety gate denied the action",
                ),
            )
        }
        val packageName = place?.packageName
        if (packageName == null || packageName !in approvedPackages) {
            return Guard.Reject(
                PluginCallResult.Error(
                    TurnGameErrors.NOT_ALLOWED,
                    "Foreground package ${packageName ?: "<unknown>"} is not in the owner-approved game list",
                ),
            )
        }
        return Guard.Allow(place)
    }

    // -- profiles / storage ------------------------------------------------------------------

    private fun resolveProfile(profileId: String?, packageName: String?): GameProfile? {
        if (profileId != null) {
            return customProfiles[profileId]
                ?: GameProfiles.builtIn(profileId)
                ?: if (profileId == GameProfiles.GENERIC_ID) GameProfiles.GENERIC else null
        }
        return GameProfiles.forPackage(packageName)
            ?: customProfiles.values.firstOrNull { it.matchesPackage(packageName) }
            ?: GameProfiles.GENERIC
    }

    private fun allProfiles(): List<GameProfile> =
        (GameProfiles.BUILT_IN + customProfiles.values).distinctBy { it.id }

    private fun loadApprovedPackagesFrom(store: riffet.mobile.plugin.PluginStorage) {
        val raw = store.getString(KEY_APPROVED_PACKAGES) ?: return
        runCatching { PluginJson.decodeFromString<List<String>>(raw) }
            .getOrDefault(emptyList())
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .forEach { approvedPackages.add(it) }
    }

    private fun loadCustomProfiles() {
        val h = host ?: return
        h.storage.keys().filter { it.startsWith(KEY_PROFILE_PREFIX) }.forEach { key ->
            val raw = h.storage.getString(key) ?: return@forEach
            runCatching { PluginJson.decodeFromString(GameProfile.serializer(), raw) }
                .onSuccess { customProfiles[it.id] = it }
                .onFailure { h.log("turn-game: failed to load profile from $key: ${it.message}") }
        }
    }

    private suspend fun uploadFrame(ctx: PluginCallContext, frame: CapturedFrame, prefix: String): String? {
        val bytes = frame.jpegBytes ?: return null
        // ctx.uploadFile is a function-type property, so arguments must be positional.
        return ctx.uploadFile(
            "turngame-$prefix-${frame.timestampMs}.jpg",
            "image/jpeg",
            bytes,
            frame.width,
            frame.height,
        )
    }

    /** Emits the profile's calibrated crop ROIs so the server can crop without a profile lookup. */
    private fun kotlinx.serialization.json.JsonObjectBuilder.putProfileGeometry(profile: GameProfile) {
        profile.handRoi?.let { put("handRoi", PluginJson.encodeToJsonElement(RectNorm.serializer(), it)) }
        profile.boardRoi?.let { put("boardRoi", PluginJson.encodeToJsonElement(RectNorm.serializer(), it)) }
        profile.turnButtonRoi?.let { put("turnButtonRoi", PluginJson.encodeToJsonElement(RectNorm.serializer(), it)) }
    }

    private data class PlayReport(
        val abort: PluginCallResult.Error? = null,
        val executed: Int = 0,
        val fileId: String? = null,
        val width: Int = 0,
        val height: Int = 0,
    )

    companion object {
        const val PLUGIN_ID = "riffet.mobile.turn-game"
        const val VERSION = "0.1.0"

        const val OP_PROFILES_LIST = "profiles.list"
        const val OP_PROFILES_UPSERT = "profiles.upsert"
        const val OP_OBSERVE_BOARD = "observe_board"
        const val OP_WAIT_TURN = "wait_turn"
        const val OP_PLAY = "play"
        const val OP_STATUS = "status"

        val OPERATIONS: Set<String> = setOf(
            OP_PROFILES_LIST,
            OP_PROFILES_UPSERT,
            OP_OBSERVE_BOARD,
            OP_WAIT_TURN,
            OP_PLAY,
            OP_STATUS,
        )

        private const val KEY_APPROVED_PACKAGES = "turngame.approvedPackages"
        private const val KEY_PROFILE_PREFIX = "turngame.profile."

        val PluginJson: Json = Json {
            ignoreUnknownKeys = true
            encodeDefaults = true
        }
    }
}

// -- small argument accessors (camelCase; snake_case tolerated by codec for geometry) --------

private fun JsonObject.str(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.contentOrNull

private fun JsonObject.int(key: String): Int? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonPrimitive?.intOrNull

private fun JsonObject.long(key: String): Long? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonPrimitive?.longOrNull

private fun JsonObject.double(key: String): Double? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonPrimitive?.doubleOrNull

private fun JsonObject.boolean(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonPrimitive?.booleanOrNull
