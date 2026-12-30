package riffet.mobile.plugin.screenagent

import riffet.mobile.plugin.ActuatorOp
import riffet.mobile.plugin.GesturePlanner
import riffet.mobile.plugin.GlobalNavAction
import riffet.mobile.plugin.HostPermission
import riffet.mobile.plugin.MobilePlugin
import riffet.mobile.plugin.MobilePluginHost
import riffet.mobile.plugin.MobilePluginManifest
import riffet.mobile.plugin.PluginCallContext
import riffet.mobile.plugin.PluginCallResult
import riffet.mobile.plugin.PointNorm
import riffet.mobile.plugin.SafetyDecision
import riffet.mobile.plugin.SettleMode
import riffet.mobile.plugin.UiTreeSnapshot
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Error codes shared with the host safety vocabulary (see prompts/screen-error catalog). */
object ScreenAgentErrors {
    const val NOT_ALLOWED = "DEVICE_NOT_ALLOWED"
    const val HANDOFF = "DEVICE_HANDOFF_REQUIRED"
    const val STOPPED = "DEVICE_STOPPED"
    const val FAILED = "DEVICE_FAILED"
    const val INVALID_ARGUMENT = "INVALID_ARGUMENT"
    const val REF_EXPIRED = "REF_EXPIRED"
    const val NO_TREE = "NO_ACTIVE_TREE"
}

/**
 * Generic R3 screen reader / controller plugin, fully pluginized from the old `ScreenActionGate`.
 *
 * Security model (docs/MOBILE-PLUGINS.md §2):
 * - The scope is [riffet.mobile.plugin.AppScope.AllNonBlocked]: the host SafetyGate still enforces
 *   the owner's device BLOCK list (banking/payment apps) and the anti-IAP fuse; this plugin can
 *   never approve a package itself.
 * - `observe` runs the safety gate before touching the tree or the screenshot pipe; a blocked
 *   foreground returns only `{ untrusted, blocked, package }` and withholds the ref baseline.
 * - `act` runs the whole batch inside an exclusive arbiter lease that permits obstacle clearing,
 *   re-checks emergency stop + safety before every step, and guards `@eN` targets with a stale
 *   text comparison so a reordered/repurposed list slot cannot be tapped by mistake.
 */
class ScreenAgentPlugin(
    private val controlGesture: suspend (suspend () -> PluginCallResult) -> PluginCallResult = { run -> run() },
) : MobilePlugin {
    override val manifest: MobilePluginManifest
        get() = MobilePluginManifest(
            id = PLUGIN_ID,
            name = "通用读屏操控",
            version = VERSION,
            defaultEnabled = true,
            permissions = setOf(
                HostPermission.EVENTS_READ,
                HostPermission.NODES_QUERY,
                HostPermission.VISION_CAPTURE,
                HostPermission.ACT_DISCRETE,
                HostPermission.ACT_GESTURE,
                HostPermission.APP_LAUNCH,
                HostPermission.SERVER_BRIDGE,
            ),
            ops = OPERATIONS,
        )

    private inner class Activation(val host: MobilePluginHost) {
        val visual = ScreenAgentVisual(controlGesture) { activation === this }
    }

    @Volatile private var activation: Activation? = null
    val isActive: Boolean get() = activation != null

    /** One stable-ref tracker per conversation session, LRU-capped at 8 sessions. */
    private val tracker = ScreenRefTracker()

    override suspend fun onActivate(host: MobilePluginHost) {
        activation = Activation(host)
        host.log("screen-agent activated")
    }

    /** The owner switch must revoke pending input before asynchronous lifecycle reconciliation. */
    fun revoke() {
        activation = null
    }

    override suspend fun onDeactivate() = revoke()

    override suspend fun onRemoteCall(ctx: PluginCallContext): PluginCallResult {
        val current = activation ?: return PluginCallResult.Error(
            ScreenAgentErrors.FAILED,
            "screen-agent is not activated",
        )
        if ("waitForReturn" in ctx.args && ctx.op != OP_ACT_AND_OBSERVE && ctx.op != OP_ROUND_IF_UNCHANGED) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "waitForReturn is only available on observed taps")
        }
        if ("webHost" in ctx.args && ctx.op != OP_ENTRY_IF_UNCHANGED && ctx.op != OP_ROUND_IF_UNCHANGED && ctx.op != OP_EXIT_IF_UNCHANGED) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "webHost requires a guarded target")
        }
        val h = current.host
        val visual = current.visual
        return when (ctx.op) {
            OP_OBSERVE -> observe(h, ctx)
            OP_ACT -> act(h, ctx)
            OP_LAUNCH -> launch(h, ctx)
            OP_CAPTURE_FRAME -> visual.captureFrame(h, ctx)
            OP_WATCH_FRAME -> visual.watchFrame(h, ctx)
            OP_ACT_IF_UNCHANGED, OP_ACT_AND_OBSERVE, OP_EXIT_IF_UNCHANGED,
            OP_ENTRY_IF_UNCHANGED, OP_ROUND_IF_UNCHANGED -> visual.actIfUnchanged(h, ctx)
            OP_WAIT_VISUAL -> visual.waitVisual(h, ctx)
            OP_ACT_GESTURES -> visual.actGestures(h, ctx)
            OP_STATUS -> visual.status(h, ctx)
            else -> PluginCallResult.Error(
                ScreenAgentErrors.FAILED,
                "Operation '${ctx.op}' is not supported by $PLUGIN_ID",
            )
        }
    }

    // -- observe -----------------------------------------------------------------------------

    private suspend fun observe(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        if (h.safety.isStopped()) {
            return PluginCallResult.Error(ScreenAgentErrors.STOPPED, "Owner emergency stop is active")
        }
        val place = h.signals.currentPlace.value
        val packageName = place?.packageName?.takeIf { it.isNotEmpty() }
        val verdict = h.safety.checkAction(packageName, place?.activityName)
        if (verdict.decision == SafetyDecision.HANDOFF_OWNER) {
            // Payment/IAP surface: withhold everything and hand the surface to the owner.
            tracker.withheld(ctx.sessionId)
            return PluginCallResult.Error(
                verdict.code ?: ScreenAgentErrors.HANDOFF,
                verdict.reason ?: "Safety kernel handed the surface off to the owner",
            )
        }
        if (!verdict.allowed) {
            // Device BLOCK / out-of-scope: return only the marker, never nodes or screenshots.
            tracker.withheld(ctx.sessionId)
            return PluginCallResult.Ok(
                buildJsonObject {
                    put("untrusted", true)
                    put("blocked", true)
                    put("package", packageName)
                },
            )
        }

        val maxNodes = ctx.args.int("maxNodes")?.coerceIn(1, 2000) ?: DEFAULT_MAX_NODES
        val snapshot = h.nodes.captureActiveTree(maxNodes = maxNodes, maxDepth = 60)
            ?: return PluginCallResult.Error(ScreenAgentErrors.NO_TREE, "No active UI tree available")

        val since = ctx.args.str("since")
        val observation = tracker.observe(ctx.sessionId, snapshot, since = since, maxNodes = maxNodes)

        var fileId: String? = null
        if (ctx.args.boolean("includeScreenshot") == true) {
            val frame = h.vision.capture(maxEdge = SCREENSHOT_EDGE, includeJpeg = true, includeLuma = false)
            val bytes = frame?.jpegBytes
            if (frame != null && bytes != null) {
                fileId = ctx.uploadFile(
                    "screen-agent-${observation.snapshotId}-${frame.timestampMs}.jpg",
                    "image/jpeg",
                    bytes,
                    frame.width,
                    frame.height,
                )
            }
        }

        return PluginCallResult.Ok(buildJsonObject {
            put("untrusted", true)
            put("snapshotId", observation.snapshotId)
            observation.baseSnapshotId?.let { put("base", it) }
            put("package", observation.packageName)
            put("contentHash", observation.contentHash)
            putObservationBody(observation)
            fileId?.let { put("fileId", it) }
        })
    }

    // -- act ---------------------------------------------------------------------------------

    private suspend fun act(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val steps = decodeSteps(ctx.args["steps"])
            ?: return PluginCallResult.Error(
                ScreenAgentErrors.INVALID_ARGUMENT,
                "steps must list 1 to $MAX_STEPS steps",
            )
        val observeAfter = ctx.args.boolean("observe") == true

        // The whole batch holds the exclusive lease so no other exclusive controller interleaves;
        // obstacle-clearing reflex rules are admitted and their tags collected via the lease pair.
        val (report, leaseInterventions) = h.arbiter.withExclusiveLease(
            ownerId = "screen-agent:${ctx.sessionId}",
            allowObstacleClear = true,
        ) {
            runSteps(h, ctx.sessionId, steps)
        }

        var observationJson: JsonObject? = null
        var snapshotId: String? = null
        if (observeAfter && report.stoppedAt == null) {
            val fresh = h.nodes.captureActiveTree()
            if (fresh != null) {
                val observation = tracker.observe(
                    ctx.sessionId,
                    fresh,
                    since = tracker.lastSnapshotId(ctx.sessionId),
                )
                snapshotId = observation.snapshotId
                observationJson = observationJson(observation)
            }
        }

        val interventions = (leaseInterventions + report.actInterventions).distinct()
        return PluginCallResult.Ok(
            buildJsonObject {
                put("untrusted", true)
                report.packageName?.let { put("package", it) }
                putJsonArray("steps") { report.results.forEach { add(it) } }
                report.stoppedAt?.let { put("stoppedAt", it) }
                putJsonArray("intervenedBy") { interventions.forEach { add(JsonPrimitive(it)) } }
                snapshotId?.let { put("snapshotId", it) }
                observationJson?.let { put("observation", it) }
            },
        )
    }

    private data class StepReport(
        val results: MutableList<JsonObject> = mutableListOf(),
        var stoppedAt: Int? = null,
        var packageName: String? = null,
        val actInterventions: MutableList<String> = mutableListOf(),
    )

    private suspend fun runSteps(h: MobilePluginHost, sessionId: String, steps: List<Step>): StepReport {
        val report = StepReport()
        var before: UiTreeSnapshot? = h.nodes.captureActiveTree()
        report.packageName = h.signals.currentPlace.value?.packageName

        for ((index, step) in steps.withIndex()) {
            if (h.safety.isStopped()) {
                report.results += stepFailure(step.action, ScreenAgentErrors.STOPPED, "Owner emergency stop is active")
                report.stoppedAt = index
                break
            }
            val place = h.signals.currentPlace.value
            val verdict = h.safety.checkAction(place?.packageName, place?.activityName)
            if (!verdict.allowed) {
                report.results += stepFailure(
                    step.action,
                    verdict.code ?: ScreenAgentErrors.NOT_ALLOWED,
                    verdict.reason ?: "Safety gate denied the action",
                )
                report.stoppedAt = index
                break
            }

            val outcome = executeStep(h, sessionId, step, before)
            report.results += outcome.json
            outcome.interventions.forEach { report.actInterventions += it }
            // A failed capture cannot bind the next ref to a screen from before this step.
            before = outcome.afterTree
            if (!outcome.ok) {
                report.stoppedAt = index
                break
            }
        }
        return report
    }

    private suspend fun executeStep(
        h: MobilePluginHost,
        sessionId: String,
        step: Step,
        before: UiTreeSnapshot?,
    ): StepOutcome {
        return when (step.action) {
            "tap" -> discreteTap(h, sessionId, step, before, longPress = false)
            "long_press" -> discreteTap(h, sessionId, step, before, longPress = true)
            "type" -> typeText(h, sessionId, step, before)
            "swipe" -> swipe(h, sessionId, step, before)
            "back", "home", "recents", "notifications", "quick_settings" -> globalNav(h, step, before)
            "wait_stable" -> waitStable(h, step, before)
            else -> StepOutcome.failure(step.action, ScreenAgentErrors.INVALID_ARGUMENT, "Unknown action '${step.action}'")
        }
    }

    // -- individual steps --------------------------------------------------------------------

    private suspend fun discreteTap(
        h: MobilePluginHost,
        sessionId: String,
        step: Step,
        before: UiTreeSnapshot?,
        longPress: Boolean,
    ): StepOutcome {
        val op: ActuatorOp
        var targetLabel: String? = null
        if (step.ref != null) {
            val resolution = tracker.resolve(sessionId, step.ref, before)
            when (resolution) {
                is RefResolution.Resolved -> {
                    targetLabel = resolution.label.takeIf { it.isNotBlank() }
                    val holdMs = step.holdMs?.coerceIn(1L, 5_000L)
                    op = if (longPress) {
                        ActuatorOp.LongPressPoint(resolution.point, holdMs ?: LONG_PRESS_MS, targetLabel)
                    } else {
                        ActuatorOp.ClickNode(resolution.node.id, resolution.point, targetLabel)
                    }
                }
                is RefResolution.StaleText -> return StepOutcome.failure(
                    step.action,
                    ScreenAgentErrors.REF_EXPIRED,
                    "${step.ref} now shows \"${resolution.actualLabel.take(40)}\" (was \"${resolution.expectedLabel.take(40)}\"); observe again",
                )
                is RefResolution.Expired -> return StepOutcome.failure(
                    step.action,
                    ScreenAgentErrors.REF_EXPIRED,
                    resolution.reason,
                )
            }
        } else {
            val x = step.x
            val y = step.y
            if (x == null || y == null) {
                return StepOutcome.failure(step.action, ScreenAgentErrors.INVALID_ARGUMENT, "Give ref or x, y")
            }
            val point = PointNorm(x, y).clamp()
            val holdMs = step.holdMs?.coerceIn(1L, 5_000L)
            op = if (longPress) ActuatorOp.LongPressPoint(point, holdMs ?: LONG_PRESS_MS)
            else ActuatorOp.TapPoint(point, holdMs ?: TAP_MS)
        }

        val result = h.actuator.perform(op, settle = SettleMode.A11Y_QUIET)
        if (!result.ok) {
            return StepOutcome.failure(step.action, result.code ?: ScreenAgentErrors.FAILED, result.message)
        }
        return settledOutcome(h, step.action, before, result.intervenedBy) {
            targetLabel?.let { put("target", it.take(80)) }
            if (longPress) put("longPress", true)
        }
    }

    private suspend fun typeText(
        h: MobilePluginHost,
        sessionId: String,
        step: Step,
        before: UiTreeSnapshot?,
    ): StepOutcome {
        val text = step.text
        if (text == null) {
            return StepOutcome.failure("type", ScreenAgentErrors.INVALID_ARGUMENT, "text is required")
        }
        var nodeId: String? = null
        if (step.ref != null) {
            val resolution = tracker.resolve(sessionId, step.ref, before)
            when (resolution) {
                is RefResolution.Resolved -> {
                    if (!resolution.node.editable) {
                        return StepOutcome.failure("type", ScreenAgentErrors.INVALID_ARGUMENT, "${step.ref} is not a text field")
                    }
                    nodeId = resolution.node.id
                }
                is RefResolution.StaleText -> return StepOutcome.failure(
                    "type",
                    ScreenAgentErrors.REF_EXPIRED,
                    "${step.ref} changed since the last observation; observe again",
                )
                is RefResolution.Expired -> return StepOutcome.failure("type", ScreenAgentErrors.REF_EXPIRED, resolution.reason)
            }
        }
        val result = h.actuator.perform(
            ActuatorOp.SetText(text = text, nodeId = nodeId, submit = step.submit),
            settle = SettleMode.A11Y_QUIET,
        )
        if (!result.ok) {
            return StepOutcome.failure("type", result.code ?: ScreenAgentErrors.FAILED, result.message)
        }
        return settledOutcome(h, "type", before, result.intervenedBy) {
            put("length", text.length)
            if (step.submit) put("submit", true)
        }
    }

    private suspend fun swipe(
        h: MobilePluginHost,
        sessionId: String,
        step: Step,
        before: UiTreeSnapshot?,
    ): StepOutcome {
        val direction = step.direction?.takeIf { it in SWIPE_DIRECTIONS }
            ?: return StepOutcome.failure(
                "swipe",
                ScreenAgentErrors.INVALID_ARGUMENT,
                "direction must be up, down, left or right",
            )

        val anchor: PointNorm = if (step.ref != null) {
            when (val resolution = tracker.resolve(sessionId, step.ref, before)) {
                is RefResolution.Resolved -> resolution.point
                is RefResolution.StaleText -> return StepOutcome.failure(
                    "swipe",
                    ScreenAgentErrors.REF_EXPIRED,
                    "${step.ref} changed since the last observation; observe again",
                )
                is RefResolution.Expired -> return StepOutcome.failure("swipe", ScreenAgentErrors.REF_EXPIRED, resolution.reason)
            }
        } else {
            PointNorm(step.x ?: DEFAULT_CENTER_X, step.y ?: DEFAULT_CENTER_Y).clamp()
        }

        val distanceX = step.distanceX?.coerceIn(1, 900) ?: DEFAULT_SWIPE_X
        val distanceY = step.distanceY?.coerceIn(1, 900) ?: DEFAULT_SWIPE_Y
        // The finger travels in `direction`; "up" drags from below the anchor to above it.
        val (from, to) = when (direction) {
            "up" -> PointNorm(anchor.x, (anchor.y + distanceY).coerceAtMost(999)) to
                PointNorm(anchor.x, (anchor.y - distanceY).coerceAtLeast(0))
            "down" -> PointNorm(anchor.x, (anchor.y - distanceY).coerceAtLeast(0)) to
                PointNorm(anchor.x, (anchor.y + distanceY).coerceAtMost(999))
            "left" -> PointNorm((anchor.x + distanceX).coerceAtMost(999), anchor.y) to
                PointNorm((anchor.x - distanceX).coerceAtLeast(0), anchor.y)
            else -> PointNorm((anchor.x - distanceX).coerceAtLeast(0), anchor.y) to
                PointNorm((anchor.x + distanceX).coerceAtMost(999), anchor.y)
        }
        val stroke = GesturePlanner.linearDrag(
            from = from,
            to = to,
            durationMs = step.durationMs?.coerceIn(40L, 3_000L) ?: SWIPE_MS,
        )
        val result = h.actuator.perform(ActuatorOp.DragStroke(stroke), settle = SettleMode.A11Y_QUIET)
        if (!result.ok) {
            return StepOutcome.failure("swipe", result.code ?: ScreenAgentErrors.FAILED, result.message)
        }
        return settledOutcome(h, "swipe", before, result.intervenedBy) {
            put("direction", direction)
        }
    }

    private suspend fun globalNav(h: MobilePluginHost, step: Step, before: UiTreeSnapshot?): StepOutcome {
        val nav = GlobalNavAction.of(step.action)
            ?: return StepOutcome.failure(step.action, ScreenAgentErrors.INVALID_ARGUMENT, "Unknown global action")
        val result = h.actuator.perform(ActuatorOp.GlobalAction(nav), settle = SettleMode.A11Y_QUIET)
        if (!result.ok) {
            return StepOutcome.failure(step.action, result.code ?: ScreenAgentErrors.FAILED, result.message)
        }
        return settledOutcome(h, step.action, before, result.intervenedBy)
    }

    private suspend fun waitStable(h: MobilePluginHost, step: Step, before: UiTreeSnapshot?): StepOutcome {
        val timeoutMs = step.timeoutMs?.coerceIn(0L, 10_000L) ?: WAIT_STABLE_TIMEOUT_MS
        val frame = h.vision.waitFrameStable(timeoutMs = timeoutMs)
        val after = h.nodes.captureActiveTree()
        val effect = effectOf(before, after)
        val json = buildJsonObject {
            put("action", "wait_stable")
            put("ok", true)
            effect?.let { put("effect", it) }
            put("stable", frame != null)
        }
        return StepOutcome(json = json, ok = true, afterTree = after)
    }

    /** Captures the post-action tree and classifies the effect. */
    private suspend fun settledOutcome(
        h: MobilePluginHost,
        action: String,
        before: UiTreeSnapshot?,
        interventions: List<String>,
        extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {},
    ): StepOutcome {
        val after = h.nodes.captureActiveTree()
        val effect = effectOf(before, after)
        val json = buildJsonObject {
            put("action", action)
            put("ok", true)
            effect?.let { put("effect", it) }
            interventions.takeIf { it.isNotEmpty() }?.let { list ->
                putJsonArray("intervenedBy") { list.forEach { add(JsonPrimitive(it)) } }
            }
            extra()
        }
        return StepOutcome(json = json, ok = true, afterTree = after, interventions = interventions)
    }

    private fun effectOf(before: UiTreeSnapshot?, after: UiTreeSnapshot?): String? {
        val b = ScreenActionEffect.fingerprint(before) ?: return null
        val a = ScreenActionEffect.fingerprint(after) ?: return null
        return ScreenActionEffect.classify(b, a).wire
    }

    // -- launch ------------------------------------------------------------------------------

    private suspend fun launch(h: MobilePluginHost, ctx: PluginCallContext): PluginCallResult {
        val packageName = ctx.args.str("packageName") ?: ctx.args.str("package")
        if (packageName.isNullOrBlank()) {
            return PluginCallResult.Error(ScreenAgentErrors.INVALID_ARGUMENT, "packageName is required")
        }
        val verdict = h.safety.checkAction(packageName, null)
        if (!verdict.allowed) {
            return PluginCallResult.Error(
                verdict.code ?: ScreenAgentErrors.NOT_ALLOWED,
                verdict.reason ?: "Safety gate denied launching $packageName",
            )
        }
        val result = h.actuator.perform(
            ActuatorOp.LaunchApp(packageName),
            settle = SettleMode.A11Y_QUIET,
        )
        if (!result.ok) {
            return PluginCallResult.Error(
                result.code ?: ScreenAgentErrors.FAILED,
                result.message ?: "Failed to launch $packageName",
            )
        }
        return PluginCallResult.Ok(
            buildJsonObject {
                put("package", packageName)
                put("launched", true)
                result.intervenedBy.takeIf { it.isNotEmpty() }?.let { list ->
                    putJsonArray("intervenedBy") { list.forEach { add(JsonPrimitive(it)) } }
                }
            },
        )
    }

    // -- JSON helpers ------------------------------------------------------------------------

    private fun kotlinx.serialization.json.JsonObjectBuilder.putObservationBody(observation: ScreenObservation) {
        val diff = observation.diff
        if (diff != null) {
            put("diff", buildJsonObject {
                putJsonArray("added") { diff.added.forEach { add(nodeJson(it)) } }
                putJsonArray("changed") { diff.changed.forEach { add(nodeJson(it)) } }
                putJsonArray("removed") { diff.removed.forEach { add(JsonPrimitive(it)) } }
            })
        } else {
            putJsonArray("nodes") { observation.nodes.forEach { add(nodeJson(it)) } }
        }
    }

    private fun observationJson(observation: ScreenObservation): JsonObject = buildJsonObject {
        put("snapshotId", observation.snapshotId)
        observation.baseSnapshotId?.let { put("base", it) }
        put("package", observation.packageName)
        put("contentHash", observation.contentHash)
        putObservationBody(observation)
    }

    private fun nodeJson(tracked: TrackedNode): JsonObject = buildJsonObject {
        val node = tracked.node
        put("ref", tracked.ref)
        put("role", roleOf(node.className))
        node.text?.takeIf { it.isNotBlank() }?.let { put("text", it) }
        node.desc?.takeIf { it.isNotBlank() }?.let { put("desc", it) }
        node.shortViewId?.takeIf { it.isNotBlank() }?.let { put("resourceId", it) }
        val bounds = tracked.bounds
        put("bounds", JsonArray(listOf(
            JsonPrimitive(bounds.left), JsonPrimitive(bounds.top), JsonPrimitive(bounds.right), JsonPrimitive(bounds.bottom),
        )))
        put("centerX", tracked.point.x)
        put("centerY", tracked.point.y)
        if (node.clickable) put("clickable", true)
        if (node.longClickable) put("longClickable", true)
        if (node.editable) put("editable", true)
        if (node.scrollable) put("scrollable", true)
        if (node.checkable) put("checked", node.checked)
        if (!node.enabled) put("disabled", true)
    }

    private fun roleOf(className: String?): String =
        className?.substringAfterLast('.')?.lowercase()?.takeIf { it.isNotEmpty() } ?: "view"

    private fun stepFailure(action: String, code: String, message: String?): JsonObject = buildJsonObject {
        put("action", action)
        put("ok", false)
        put("code", code)
        message?.let { put("message", it) }
    }

    private data class StepOutcome(
        val json: JsonObject,
        val ok: Boolean,
        val afterTree: UiTreeSnapshot? = null,
        val interventions: List<String> = emptyList(),
    ) {
        companion object {
            fun failure(action: String, code: String, message: String?): StepOutcome = StepOutcome(
                json = buildJsonObject {
                    put("action", action)
                    put("ok", false)
                    put("code", code)
                    message?.let { put("message", it) }
                },
                ok = false,
            )
        }
    }

    private data class Step(
        val action: String,
        val ref: String?,
        val x: Int?,
        val y: Int?,
        val text: String?,
        val submit: Boolean,
        val direction: String?,
        val timeoutMs: Long?,
        val holdMs: Long?,
        val durationMs: Long?,
        val distanceX: Int?,
        val distanceY: Int?,
    )

    private fun decodeSteps(raw: kotlinx.serialization.json.JsonElement?): List<Step>? {
        val array = raw as? JsonArray ?: return null
        if (array.isEmpty() || array.size > MAX_STEPS) return null
        return array.mapNotNull { element ->
            val o = element as? JsonObject ?: return@mapNotNull null
            val action = o.str("action") ?: return@mapNotNull null
            Step(
                action = action,
                ref = o.str("ref"),
                x = o.int("x"),
                y = o.int("y"),
                text = o.str("text"),
                submit = o.boolean("submit") == true,
                direction = o.str("direction"),
                timeoutMs = o.long("timeoutMs"),
                holdMs = o.long("holdMs"),
                durationMs = o.long("durationMs"),
                distanceX = o.int("distanceX"),
                distanceY = o.int("distanceY"),
            )
        }.takeIf { it.size == array.size }
    }

    companion object {
        const val PLUGIN_ID = "riffet.mobile.screen-agent"
        const val VERSION = "0.1.0"

        const val OP_OBSERVE = "observe"
        const val OP_ACT = "act"
        const val OP_LAUNCH = "launch"
        const val OP_CAPTURE_FRAME = "capture_frame"
        const val OP_WATCH_FRAME = "watch_frame"
        const val OP_ACT_IF_UNCHANGED = "act_if_unchanged"
        const val OP_ACT_AND_OBSERVE = "act_and_observe"
        const val OP_EXIT_IF_UNCHANGED = "exit_if_unchanged"
        const val OP_ENTRY_IF_UNCHANGED = "entry_if_unchanged"
        const val OP_ROUND_IF_UNCHANGED = "round_if_unchanged"
        const val OP_WAIT_VISUAL = "wait_visual"
        const val OP_ACT_GESTURES = "act_gestures"
        const val OP_STATUS = "status"

        val OPERATIONS: Set<String> = setOf(
            OP_OBSERVE,
            OP_ACT,
            OP_LAUNCH,
            OP_CAPTURE_FRAME,
            OP_WATCH_FRAME,
            OP_ACT_IF_UNCHANGED,
            OP_ACT_AND_OBSERVE,
            OP_EXIT_IF_UNCHANGED,
            OP_ENTRY_IF_UNCHANGED,
            OP_ROUND_IF_UNCHANGED,
            OP_WAIT_VISUAL,
            OP_ACT_GESTURES,
            OP_STATUS,
        )

        const val MAX_STEPS = 20
        private const val DEFAULT_MAX_NODES = 1000
        private const val SCREENSHOT_EDGE = 1280
        private const val TAP_MS = 40L
        private const val LONG_PRESS_MS = 650L
        private const val SWIPE_MS = 350L
        private const val DEFAULT_CENTER_X = 500
        private const val DEFAULT_CENTER_Y = 600
        private const val DEFAULT_SWIPE_X = 180
        private const val DEFAULT_SWIPE_Y = 240
        private const val WAIT_STABLE_TIMEOUT_MS = 3_000L
        private val SWIPE_DIRECTIONS = setOf("up", "down", "left", "right")
    }
}

// -- small argument accessors (camelCase; tolerant of null JSON) ------------------------------

private fun JsonObject.str(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.contentOrNull
        ?.takeIf { it.isNotEmpty() }

private fun JsonObject.int(key: String): Int? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.intOrNull

private fun JsonObject.long(key: String): Long? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.longOrNull

private fun JsonObject.boolean(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.booleanOrNull
