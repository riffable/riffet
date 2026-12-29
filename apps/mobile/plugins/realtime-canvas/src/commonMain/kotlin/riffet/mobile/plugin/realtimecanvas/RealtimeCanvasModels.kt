package riffet.mobile.plugin.realtimecanvas

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.RectNorm
import riffet.mobile.plugin.RealtimeCanvasControl
import riffet.contracts.REALTIME_CANVAS_BUDGET_DEFAULT_FRAME_HEIGHT
import riffet.contracts.REALTIME_CANVAS_BUDGET_DEFAULT_FRAME_WIDTH
import riffet.contracts.REALTIME_CANVAS_BUDGET_DEFAULT_HEARTBEAT_MS
import riffet.contracts.REALTIME_CANVAS_BUDGET_DEFAULT_LEASE_MS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_FPS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_FRAME_HEIGHT
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_FRAME_WIDTH
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_HEARTBEAT_MS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_INTENT_BYTES
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_INTENT_TTL_MS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_LEASE_MS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_SLOTS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MAX_SUMMARY_BYTES
import riffet.contracts.REALTIME_CANVAS_BUDGET_MIN_HEARTBEAT_MS
import riffet.contracts.REALTIME_CANVAS_BUDGET_MIN_INTENT_TTL_MS

/** Error codes emitted by [RealtimeCanvasPlugin]. */
object RealtimeCanvasErrors {
    const val NOT_ALLOWED = "DEVICE_NOT_ALLOWED"
    const val HANDOFF = "DEVICE_HANDOFF_REQUIRED"
    const val STOPPED = "DEVICE_STOPPED"
    const val BUSY = "DEVICE_BUSY"
    const val FAILED = "DEVICE_FAILED"
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    const val NO_SESSION = "NO_ACTIVE_SESSION"
    const val STALE_INTENT = "STALE_INTENT"
    const val BUDGET_EXCEEDED = "BUDGET_EXCEEDED"
}

/** Valid tactical modes accepted in `L1TacticalIntent v1`. */
val VALID_INTENT_MODES: Set<String> = setOf(
    "control",
    "engage",
    "retreat",
    "roam",
    "farm",
    "objective",
    "hold",
    "fallback",
)

/** Safe fallback modes applied automatically when an L1 intent TTL expires. */
val VALID_FALLBACK_MODES: Set<String> = setOf(
    "hold",
    "retreat",
    "roam",
)

private val PACKAGE_NAME_RE = Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+$")

/** Lifecycle phase of the realtime canvas session state machine. */
enum class RealtimeSessionPhase(val wire: String) {
    IDLE("idle"),
    RUNNING("running"),
    HANDOFF_PAUSED("handoff_paused"),
    STOPPED("stopped"),
}

/** Validated configuration for an active realtime canvas session. */
data class RealtimeSessionConfig(
    val sessionId: String,
    val packageName: String,
    val width: Int = REALTIME_CANVAS_BUDGET_DEFAULT_FRAME_WIDTH,
    val height: Int = REALTIME_CANVAS_BUDGET_DEFAULT_FRAME_HEIGHT,
    val fps: Int = 30,
    val leaseMs: Int = REALTIME_CANVAS_BUDGET_DEFAULT_LEASE_MS,
    val heartbeatMs: Int = REALTIME_CANVAS_BUDGET_DEFAULT_HEARTBEAT_MS,
    val displayId: Int = 0,
) {
    companion object {
        private const val MIN_FRAME_EDGE = 64
        private const val MIN_LEASE_MS = 100

        fun parse(sessionId: String, args: JsonObject): Result<RealtimeSessionConfig> {
            val pkg = args.stringField("packageName")?.trim().orEmpty()
            if (pkg.isEmpty() || pkg.length > 255 || !PACKAGE_NAME_RE.matches(pkg)) {
                return Result.failure(IllegalArgumentException("packageName must be a valid Android package name"))
            }
            val width = args.intField("width") ?: REALTIME_CANVAS_BUDGET_DEFAULT_FRAME_WIDTH
            if (width !in MIN_FRAME_EDGE..REALTIME_CANVAS_BUDGET_MAX_FRAME_WIDTH) {
                return Result.failure(IllegalArgumentException("width must be between $MIN_FRAME_EDGE and $REALTIME_CANVAS_BUDGET_MAX_FRAME_WIDTH"))
            }
            val height = args.intField("height") ?: REALTIME_CANVAS_BUDGET_DEFAULT_FRAME_HEIGHT
            if (height !in MIN_FRAME_EDGE..REALTIME_CANVAS_BUDGET_MAX_FRAME_HEIGHT) {
                return Result.failure(IllegalArgumentException("height must be between $MIN_FRAME_EDGE and $REALTIME_CANVAS_BUDGET_MAX_FRAME_HEIGHT"))
            }
            if (width % 2 != 0 || height % 2 != 0) {
                return Result.failure(IllegalArgumentException("width and height must both be even"))
            }
            val fps = args.intField("fps") ?: 30
            if (fps !in 1..REALTIME_CANVAS_BUDGET_MAX_FPS) {
                return Result.failure(IllegalArgumentException("fps must be between 1 and $REALTIME_CANVAS_BUDGET_MAX_FPS"))
            }
            val leaseMs = args.intField("leaseMs") ?: REALTIME_CANVAS_BUDGET_DEFAULT_LEASE_MS
            if (leaseMs !in MIN_LEASE_MS..REALTIME_CANVAS_BUDGET_MAX_LEASE_MS) {
                return Result.failure(IllegalArgumentException("leaseMs must be between $MIN_LEASE_MS and $REALTIME_CANVAS_BUDGET_MAX_LEASE_MS"))
            }
            // Each received frame renews a hold. Even ideal delivery must beat the watchdog.
            if (fps * leaseMs <= 1000) {
                return Result.failure(IllegalArgumentException("leaseMs must exceed the frame interval (1000 / fps)"))
            }
            val heartbeatMs = args.intField("heartbeatMs") ?: REALTIME_CANVAS_BUDGET_DEFAULT_HEARTBEAT_MS
            if (heartbeatMs !in REALTIME_CANVAS_BUDGET_MIN_HEARTBEAT_MS..REALTIME_CANVAS_BUDGET_MAX_HEARTBEAT_MS) {
                return Result.failure(
                    IllegalArgumentException(
                        "heartbeatMs must be between $REALTIME_CANVAS_BUDGET_MIN_HEARTBEAT_MS and $REALTIME_CANVAS_BUDGET_MAX_HEARTBEAT_MS",
                    ),
                )
            }
            val displayId = args.intField("displayId") ?: 0
            if ("displayId" in args && args.intField("displayId") != 0) {
                return Result.failure(IllegalArgumentException("Only the main display is supported"))
            }
            return Result.success(
                RealtimeSessionConfig(
                    sessionId = sessionId,
                    packageName = pkg,
                    width = width,
                    height = height,
                    fps = fps,
                    leaseMs = leaseMs,
                    heartbeatMs = heartbeatMs,
                    displayId = displayId,
                ),
            )
        }
    }
}

/**
 * Validated `L1TacticalIntent v1` payload hot-swapped into the on-device L0 loop.
 * Never carries raw touch trajectories or high-rate images.
 */
data class L1TacticalIntent(
    val schemaVersion: Int = 1,
    val intentId: String,
    val basedOnSeq: Long,
    val ttlMs: Int,
    val mode: String,
    val aggression: Double? = null,
    val retreatHp: Int? = null,
    val control: RealtimeCanvasControl? = null,
    val targetHint: String? = null,
    val fallbackOnExpire: String = "hold",
    val acceptedAtMs: Long = 0L,
) {
    val expiresAtMs: Long get() = acceptedAtMs + ttlMs.toLong()

    fun isExpired(nowMs: Long): Boolean = nowMs >= expiresAtMs

    fun remainingTtlMs(nowMs: Long): Long = (expiresAtMs - nowMs).coerceAtLeast(0L)

    companion object {
        private const val MAX_ID_CHARS = 96
        private const val MAX_HINT_CHARS = 120
        private const val MIN_RETREAT_HP = 10
        private const val MAX_RETREAT_HP = 60

        private fun parseControl(args: JsonObject, id: String, expires: Long): RealtimeCanvasControl {
            fun JsonObject.coord(key: String) = intField(key)?.takeIf { it in 0..999 }
                ?: throw IllegalArgumentException("$key must be an integer from 0 to 999")
            fun point(key: String) = args[key]?.let {
                require(it is JsonObject) { "$key must contain x and y" }
                PointNorm(it.coord("x"), it.coord("y"))
            }
            val tap = point("tap_point")
            val roi = args["roi"]?.let {
                require(it is JsonObject) { "roi must be a rectangle" }
                RectNorm(it.coord("left"), it.coord("top"), it.coord("right"), it.coord("bottom")).also { r ->
                    require(r.width > 0 && r.height > 0) { "roi must have positive area" }
                }
            }
            val minLuma = args.intField("min_luma")
            if (roi != null || "min_luma" in args) {
                require(tap != null && roi != null && minLuma != null && minLuma in 0..255) {
                    "Brightness-gated taps require tap_point, roi and min_luma in 0..255"
                }
            }
            return RealtimeCanvasControl(id, expires, point("hold_point"), tap, roi, minLuma)
        }

        fun parse(args: JsonObject, nowMs: Long): Result<L1TacticalIntent> {
            val serializedBytes = args.toString().encodeToByteArray().size.toLong()
            if (serializedBytes > REALTIME_CANVAS_BUDGET_MAX_INTENT_BYTES) {
                return Result.failure(
                    IllegalArgumentException(
                        "intent payload exceeds budget of $REALTIME_CANVAS_BUDGET_MAX_INTENT_BYTES bytes",
                    ),
                )
            }
            val intentId = (args.stringField("intent_id") ?: args.stringField("intentId"))?.trim().orEmpty()
            if (intentId.isEmpty() || intentId.length > MAX_ID_CHARS) {
                return Result.failure(IllegalArgumentException("intent_id must be a non-empty string up to $MAX_ID_CHARS chars"))
            }
            val basedOnSeq = args.longField("based_on_seq") ?: args.longField("basedOnSeq")
                ?: return Result.failure(IllegalArgumentException("based_on_seq is required"))
            if (basedOnSeq < 0L) {
                return Result.failure(IllegalArgumentException("based_on_seq must be >= 0"))
            }
            val ttlMs = args.intField("ttl_ms") ?: args.intField("ttlMs")
                ?: return Result.failure(IllegalArgumentException("ttl_ms is required"))
            if (ttlMs !in REALTIME_CANVAS_BUDGET_MIN_INTENT_TTL_MS..REALTIME_CANVAS_BUDGET_MAX_INTENT_TTL_MS) {
                return Result.failure(
                    IllegalArgumentException(
                        "ttl_ms must be between $REALTIME_CANVAS_BUDGET_MIN_INTENT_TTL_MS and $REALTIME_CANVAS_BUDGET_MAX_INTENT_TTL_MS",
                    ),
                )
            }
            val mode = args.stringField("mode")?.trim().orEmpty()
            if (mode !in VALID_INTENT_MODES) {
                return Result.failure(IllegalArgumentException("mode must be one of ${VALID_INTENT_MODES.sorted().joinToString(", ")}"))
            }
            if (mode == "control") {
                return runCatching {
                    val control = parseControl(args, intentId, nowMs + ttlMs)
                    L1TacticalIntent(
                        intentId = intentId,
                        basedOnSeq = basedOnSeq,
                        ttlMs = ttlMs,
                        mode = mode,
                        control = control,
                        acceptedAtMs = nowMs,
                    )
                }
            }
            if (listOf("hold_point", "tap_point", "roi", "min_luma").any { it in args }) {
                return Result.failure(IllegalArgumentException("Touch parameters require mode control"))
            }
            val aggression = args.doubleField("aggression")
                ?: return Result.failure(IllegalArgumentException("aggression is required"))
            if (!aggression.isFinite() || aggression < 0.0 || aggression > 1.0) {
                return Result.failure(IllegalArgumentException("aggression must be a finite number in [0.0, 1.0]"))
            }
            val retreatHp = args.intField("retreat_hp") ?: args.intField("retreatHp")
                ?: return Result.failure(IllegalArgumentException("retreat_hp is required"))
            if (retreatHp !in MIN_RETREAT_HP..MAX_RETREAT_HP) {
                return Result.failure(IllegalArgumentException("retreat_hp must be an integer in [$MIN_RETREAT_HP, $MAX_RETREAT_HP]"))
            }
            val targetHint = (args.stringField("target_hint") ?: args.stringField("targetHint"))?.trim()?.takeIf { it.isNotEmpty() }
            if (targetHint != null && targetHint.length > MAX_HINT_CHARS) {
                return Result.failure(IllegalArgumentException("target_hint must be at most $MAX_HINT_CHARS chars"))
            }
            val fallbackObj = args["fallback"] as? JsonObject
            val fallbackOnExpire = (
                args.stringField("fallback_on_expire")
                    ?: args.stringField("fallbackOnExpire")
                    ?: fallbackObj?.stringField("on_expire")
                    ?: fallbackObj?.stringField("onExpire")
                    ?: "hold"
                ).trim()
            if (fallbackOnExpire !in VALID_FALLBACK_MODES) {
                return Result.failure(
                    IllegalArgumentException("fallback_on_expire must be one of ${VALID_FALLBACK_MODES.sorted().joinToString(", ")}"),
                )
            }
            return Result.success(
                L1TacticalIntent(
                    intentId = intentId,
                    basedOnSeq = basedOnSeq,
                    ttlMs = ttlMs,
                    mode = mode,
                    aggression = aggression,
                    retreatHp = retreatHp,
                    targetHint = targetHint,
                    fallbackOnExpire = fallbackOnExpire,
                    acceptedAtMs = nowMs,
                ),
            )
        }
    }
}

/**
 * Compact `L0StateSummary v1` returned by `summary`.
 * Deliberately carries structured state only — never raw high-FPS frame bytes or base64 images.
 */
data class L0StateSummary(
    val schemaVersion: Int = 1,
    val sessionId: String,
    val seq: Long,
    val timestampMs: Long,
    val packageName: String,
    val phase: RealtimeSessionPhase,
    val frameWidth: Int,
    val frameHeight: Int,
    val fps: Double,
    val frameSeq: Long,
    val meanLuma: Int?,
    val frameTimestampMs: Long?,
    val activeTouchSlots: Int,
    val maxSlots: Int = REALTIME_CANVAS_BUDGET_MAX_SLOTS,
    val trigger: String = "periodic",
    val intentId: String? = null,
    val effectiveMode: String = "hold",
    val intentTtlRemMs: Long = 0L,
    val fallbackActive: Boolean = false,
    val overrideReason: String? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("schema_version", schemaVersion)
        put("session_id", sessionId)
        put("seq", seq)
        put("timestamp_ms", timestampMs)
        put("package_name", packageName)
        put("phase", phase.wire)
        put("frame_width", frameWidth)
        put("frame_height", frameHeight)
        put("fps", fps)
        put("frame_seq", frameSeq)
        meanLuma?.let { put("mean_luma", it) }
        frameTimestampMs?.let { put("frame_timestamp_ms", it) }
        put("active_touch_slots", activeTouchSlots)
        put("max_slots", maxSlots)
        put("trigger", trigger)
        put(
            "exec",
            buildJsonObject {
                intentId?.let { put("intent_id", it) }
                put("mode", effectiveMode)
                put("ttl_rem_ms", intentTtlRemMs)
                put("fallback_active", fallbackActive)
                overrideReason?.let { put("override", it) }
            },
        )
    }

    fun serializedByteSize(): Long = toJsonObject().toString().encodeToByteArray().size.toLong()

    fun withinBudget(): Boolean = serializedByteSize() <= REALTIME_CANVAS_BUDGET_MAX_SUMMARY_BYTES
}

internal fun JsonObject.stringField(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

internal fun JsonObject.intField(key: String): Int? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull

internal fun JsonObject.longField(key: String): Long? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull

internal fun JsonObject.doubleField(key: String): Double? =
    (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull
