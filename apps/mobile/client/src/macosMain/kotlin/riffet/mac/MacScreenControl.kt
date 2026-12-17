package riffet.mac

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.shared.AppPolicy
import riffet.shared.AppPreferences
import riffet.shared.DeviceAppPolicies
import riffet.shared.DeviceGrants
import riffet.shared.DeviceStop
import riffet.shared.RiskCategory
import riffet.shared.RiskClassifier
import riffet.shared.ScreenEffect
import riffet.shared.ScreenElement
import riffet.shared.ScreenRefs
import riffet.shared.ScreenSnapshot
import riffet.shared.StepDecision
import riffet.shared.decideStep
import riffet.shared.pixel
import kotlin.time.Clock
import kotlin.time.Instant

/**
 * Device-side T1 screen gate for macOS (mirrors Android's `ScreenActionGate` using shared
 * [ScreenRefs], [RiskClassifier], [DeviceGrants], and [DeviceAppPolicies]).
 */
internal class MacScreenGate(
    private val preferences: AppPreferences,
    private val now: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    private val lock = Mutex()
    private val sessions = LinkedHashMap<String, ScreenRefs>()
    private val grants by lazy { DeviceGrants(preferences, now) }
    private val policies by lazy { DeviceAppPolicies(preferences, now) }
    private var lastTyped: Triple<String?, String, Long>? = null

    private fun refsFor(sessionId: String): ScreenRefs {
        sessions.remove(sessionId)?.let { existing ->
            sessions[sessionId] = existing
            return existing
        }
        val created = ScreenRefs()
        sessions[sessionId] = created
        if (sessions.size > MacScreenBudget.MAX_SESSIONS) {
            val oldest = sessions.keys.firstOrNull()
            if (oldest != null) sessions.remove(oldest)
        }
        return created
    }

    suspend fun execute(
        call: DeviceCall,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
        captureWindow: suspend (Long) -> DeviceCallOutcome,
    ): DeviceCallOutcome {
        if (!actions.accessibilityGranted()) {
            return DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, MacScreenBudget.ACCESSIBILITY_MISSING_MESSAGE)
        }
        if (call.capability == DeviceCapability.SCREEN_ACT) {
            (call.args["authorize"] as? JsonObject)?.let { return authorizeGrant(call, it, actions, awaitAction) }
        }
        return lock.withLock {
            when (call.capability) {
                DeviceCapability.SCREEN_OBSERVE -> observe(call, actions, awaitAction, captureWindow)
                DeviceCapability.SCREEN_ACT -> act(call, actions, awaitAction)
                DeviceCapability.APP_LAUNCH -> if (call.bool("list") == true) {
                    listApps(call, actions, awaitAction)
                } else {
                    launchApp(call, actions, awaitAction)
                }
                else -> DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "${call.capability} is not a T1 capability")
            }
        }
    }

    // ---- Observe -------------------------------------------------------------------------------

    private sealed interface ReadResult {
        data class Ok(val read: MacScreenRead) : ReadResult
        data class Err(val outcome: DeviceCallOutcome) : ReadResult
    }

    private suspend fun observe(
        call: DeviceCall,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
        captureWindow: suspend (Long) -> DeviceCallOutcome,
    ): DeviceCallOutcome {
        val rawWindowId = call.args["windowId"]
        val windowId = if (rawWindowId == null) {
            0L
        } else {
            MacT1Validation.validateWindowId(rawWindowId) ?: return invalid("windowId must be a positive window id")
        }
        val refs = refsFor(call.sessionId)
        val rawRead = when (val result = readScreen(call.callId, windowId, actions, awaitAction)) {
            is ReadResult.Ok -> result.read
            is ReadResult.Err -> return result.outcome
        }
        val appName = appNameOf(rawRead)
        val snapshot = refs.snapshot(MacScreenTree.toScreenRead(rawRead))
        val foreground = snapshot.foreground
        if (foreground != null && appName != null) policies.touch(foreground, appName)
        if (policies.policy(foreground) == AppPolicy.BLOCK) {
            refs.withheld()
            return DeviceCallOutcome.success(buildJsonObject {
                put("untrusted", true)
                put("blocked", true)
                foreground?.let { put("package", it) }
                appName?.let { put("app", it) }
            })
        }
        var fileIds: JsonArray? = null
        var screenshotError: String? = null
        if (call.bool("includeScreenshot") == true) {
            val targetWindow = if (windowId > 0L) windowId else rawRead.windows.firstOrNull { it.id > 0 }?.id?.toLong() ?: 0L
            if (targetWindow <= 0L) {
                screenshotError = "No window id is available for a screenshot"
            } else if (DeviceCapability.WINDOW_CAPTURE !in actions.capabilities()) {
                screenshotError = "Screen Recording permission is not granted for Riffet on this Mac"
            } else {
                val shot = captureWindow(targetWindow)
                if (shot.ok) fileIds = shot.result?.get("fileIds") as? JsonArray
                else screenshotError = shot.message ?: "Window screenshot failed"
            }
        }
        val observation = refs.observe(snapshot, call.string("since")) {
            appName?.let { put("app", it) }
            screenshotError?.let { put("screenshotError", it) }
            fileIds?.let { put("fileIds", it) }
        }
        return DeviceCallOutcome.success(observation)
    }

    private suspend fun readScreen(
        callId: String,
        windowId: Long,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): ReadResult = when (val outcome = awaitAction { actions.observeScreen(callId, windowId, MacScreenBudget.MAX_NODES, MacScreenBudget.MAX_DEPTH, it) }) {
        is MacOutcome.Screen -> ReadResult.Ok(outcome.read)
        is MacOutcome.Error -> ReadResult.Err(DeviceCallOutcome.failure(outcome.code, outcome.message))
        is MacOutcome.Failed -> ReadResult.Err(invalid(outcome.message))
        else -> ReadResult.Err(invalid("Unexpected response from accessibility reader"))
    }

    private fun appNameOf(read: MacScreenRead): String? =
        read.windows.firstOrNull { it.type == "app" && it.active }?.appName
            ?: read.windows.firstOrNull { it.type == "app" }?.appName

    // ---- Act -----------------------------------------------------------------------------------

    private data class StepInput(
        val action: String,
        val ref: String?,
        val x: Int?,
        val y: Int?,
        val text: String?,
        val submit: Boolean,
        val direction: String?,
        val timeoutMs: Int?,
        val key: String?,
        val modifiers: List<String>,
        val keys: String?,
    )

    private data class StepResult(
        val json: JsonObject,
        val ok: Boolean,
        val afterRead: MacScreenRead?,
        val afterSnapshot: ScreenSnapshot?,
    )

    private suspend fun act(
        call: DeviceCall,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): DeviceCallOutcome {
        val rawSteps = call.args["steps"] as? JsonArray ?: return invalid("steps is required")
        if (rawSteps.isEmpty() || rawSteps.size > MacScreenBudget.MAX_STEPS) {
            return invalid("steps must list 1 to ${MacScreenBudget.MAX_STEPS} steps")
        }
        val steps = rawSteps.map { item ->
            val obj = item as? JsonObject ?: return invalid("Each step must be an object")
            val mods = (obj["modifiers"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull } ?: emptyList()
            StepInput(
                action = obj.string("action") ?: "",
                ref = obj.string("ref"),
                x = obj.int("x"),
                y = obj.int("y"),
                text = (obj["text"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
                submit = obj.bool("submit") == true,
                direction = obj.string("direction"),
                timeoutMs = obj.int("timeoutMs"),
                key = obj.string("key"),
                modifiers = mods,
                keys = obj.string("keys"),
            )
        }
        val refs = refsFor(call.sessionId)
        val since = refs.sentId
        var currentRead = when (val result = readScreen(call.callId, 0L, actions, awaitAction)) {
            is ReadResult.Ok -> result.read
            is ReadResult.Err -> return result.outcome
        }
        var before = refs.snapshot(MacScreenTree.toScreenRead(currentRead))
        val results = mutableListOf<JsonObject>()
        var stoppedAt: Int? = null

        for ((index, step) in steps.withIndex()) {
            if (DeviceStop.active(now())) {
                results += failedStep(step.action, DeviceErrorCode.STOPPED, "The owner stopped screen control on this Mac")
                stoppedAt = index
                break
            }
            val outcome = try {
                runStep(call, step, refs, currentRead, before, actions, awaitAction)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (failure: Throwable) {
                StepResult(failedStep(step.action, DeviceErrorCode.FAILED, failure.message ?: failure::class.simpleName), false, null, null)
            }
            results += outcome.json
            if (outcome.afterRead != null && outcome.afterSnapshot != null) {
                currentRead = outcome.afterRead
                before = outcome.afterSnapshot
            }
            before.foreground?.let { pkg -> appNameOf(currentRead)?.let { policies.touch(pkg, it) } }
            if (!outcome.ok) {
                stoppedAt = index
                break
            }
        }

        val observation = if (call.bool("observe") == true && stoppedAt == null) {
            val freshRead = (readScreen(call.callId, 0L, actions, awaitAction) as? ReadResult.Ok)?.read
            if (freshRead != null) {
                val fresh = refs.snapshot(MacScreenTree.toScreenRead(freshRead))
                if (policies.policy(fresh.foreground) == AppPolicy.BLOCK) null
                else refs.observe(fresh, since) { appNameOf(freshRead)?.let { put("app", it) } }
            } else {
                null
            }
        } else {
            null
        }

        return DeviceCallOutcome.success(buildJsonObject {
            put("untrusted", true)
            before.foreground?.let { put("package", it) }
            observation?.get("snapshotId")?.let { put("snapshotId", it) }
            put("steps", JsonArray(results))
            stoppedAt?.let { put("stoppedAt", it) }
            observation?.let { put("observation", it) }
        })
    }

    private suspend fun runStep(
        call: DeviceCall,
        step: StepInput,
        refs: ScreenRefs,
        read: MacScreenRead,
        before: ScreenSnapshot,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepResult {
        val pkg = before.foreground
        val appLabel = appNameOf(read) ?: pkg ?: "this app"
        val modifying = step.action in setOf("tap", "long_press", "type", "swipe", "scroll", "hotkey", "shortcut")
        if (modifying && policies.policy(pkg) == AppPolicy.BLOCK) {
            return StepResult(failedStep(step.action, DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of $appLabel on this Mac"), false, null, null)
        }
        return when (step.action) {
            "tap", "long_press" -> tapStep(call, step, refs, read, before, appLabel, actions, awaitAction)
            "type" -> typeStep(call, step, refs, read, before, appLabel, actions, awaitAction)
            "swipe", "scroll" -> scrollStep(call, step, refs, read, before, actions, awaitAction)
            "back" -> shortcutStep(call, step.action, MacShortcut("[", listOf("command")), refs, read, before, appLabel, actions, awaitAction)
            "home" -> shortcutStep(call, step.action, MacShortcut("escape", emptyList()), refs, read, before, appLabel, actions, awaitAction)
            "hotkey", "shortcut" -> {
                val shortcut = if (step.keys != null) {
                    MacT1Validation.parseShortcutCombo(step.keys)
                } else {
                    MacT1Validation.validateShortcut(step.key, step.modifiers)
                } ?: return StepResult(failedStep(step.action, DeviceErrorCode.FAILED, "Invalid or disallowed keyboard shortcut"), false, null, null)
                shortcutStep(call, step.action, shortcut, refs, read, before, appLabel, actions, awaitAction)
            }
            "wait_stable" -> waitStableStep(call, step, refs, before, actions, awaitAction)
            else -> StepResult(failedStep(step.action, DeviceErrorCode.FAILED, "Unknown action ${step.action}"), false, null, null)
        }
    }

    private fun resolveTarget(refs: ScreenRefs, step: StepInput, screen: ScreenSnapshot): Result<ScreenElement?> {
        val ref = step.ref
        if (ref != null) {
            if (MacT1Validation.validateRef(ref) == null) return Result.failure(IllegalArgumentException("Invalid ref $ref"))
            val element = screen.byRef[ref] ?: return Result.failure(IllegalStateException("$ref is no longer on screen; observe again"))
            val seen = refs.sent?.byRef?.get(ref)
            if (seen != null && !element.editable && seen.label != element.label) {
                return Result.failure(IllegalStateException("$ref now shows \"${element.label.take(40)}\" (was \"${seen.label.take(40)}\"); observe again"))
            }
            return Result.success(element)
        }
        val x = step.x ?: return Result.failure(IllegalArgumentException("Give ref or x, y"))
        val y = step.y ?: return Result.failure(IllegalArgumentException("Give ref or x, y"))
        if (x !in 0..999 || y !in 0..999) return Result.failure(IllegalArgumentException("x and y must be integers from 0 to 999"))
        return Result.success(screen.at(x, y))
    }

    private suspend fun tapStep(
        call: DeviceCall,
        step: StepInput,
        refs: ScreenRefs,
        read: MacScreenRead,
        before: ScreenSnapshot,
        appLabel: String,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepResult {
        val longPress = step.action == "long_press"
        val element = resolveTarget(refs, step, before).getOrElse {
            return StepResult(failedStep(step.action, DeviceErrorCode.FAILED, it.message), false, null, null)
        }
        val label = element?.let { it.label.ifEmpty { before.innerText(it) } }?.takeIf { it.isNotBlank() }?.take(80)
        val category = if (longPress || element == null) null else RiskClassifier.ofTap(element, before)
        val content = if (category == RiskCategory.SEND) composedText(before) else null
        val gate = authorizeStep(call, step.action, before.foreground, appLabel, category, label, content, actions, awaitAction)
        if (gate.failure != null) return StepResult(gate.failure, false, null, null)

        val (gx, gy) = if (step.x != null && step.y != null) step.x to step.y else element!!.centerX to element.centerY
        val px = read.originX + pixel(gx, read.width.coerceAtLeast(1))
        val py = read.originY + pixel(gy, read.height.coerceAtLeast(1))
        val elementId = if (step.x == null) element?.node?.handle as? String else null
        val outcome = awaitAction { actions.performClick(call.callId, elementId, px, py, longPress, it) }
        if (outcome !is MacOutcome.Done) {
            return StepResult(stepOutcomeFailure(step.action, outcome, label, category), false, null, null)
        }
        return settled(call.callId, step.action, refs, before, actions, awaitAction) {
            label?.let { put("target", it) }
            category?.let { put("category", it.wire) }
            gate.authorizedBy?.let { put("authorizedBy", it) }
        }
    }

    private suspend fun typeStep(
        call: DeviceCall,
        step: StepInput,
        refs: ScreenRefs,
        read: MacScreenRead,
        before: ScreenSnapshot,
        appLabel: String,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepResult {
        val text = step.text ?: return StepResult(failedStep("type", DeviceErrorCode.FAILED, "text is required"), false, null, null)
        if (text.length > MacScreenBudget.MAX_TEXT_LENGTH) {
            return StepResult(failedStep("type", DeviceErrorCode.FAILED, "text must be at most ${MacScreenBudget.MAX_TEXT_LENGTH} characters"), false, null, null)
        }
        val field = if (step.ref != null) {
            resolveTarget(refs, step, before).getOrElse {
                return StepResult(failedStep("type", DeviceErrorCode.FAILED, it.message), false, null, null)
            }
        } else {
            before.elements.firstOrNull { it.editable && it.node.focused }
        }
        if (step.ref != null && field != null && !field.editable) {
            return StepResult(failedStep("type", DeviceErrorCode.FAILED, "${field.ref} is not a text field"), false, null, null)
        }
        var category: RiskCategory? = null
        var authorizedBy: String? = null
        if (step.submit) {
            category = RiskClassifier.ofSubmit(field)
            val targetLabel = field?.hint ?: field?.label?.ifEmpty { null }
            val gate = authorizeStep(call, "type", before.foreground, appLabel, category, targetLabel, text, actions, awaitAction)
            if (gate.failure != null) return StepResult(gate.failure, false, null, null)
            authorizedBy = gate.authorizedBy
        }
        val elementId = field?.node?.handle as? String
        val outcome = awaitAction { actions.performType(call.callId, elementId, text, step.submit, it) }
        val verified = when (outcome) {
            is MacOutcome.Text -> outcome.value ?: "unknown"
            MacOutcome.Done -> "unknown"
            else -> return StepResult(stepOutcomeFailure("type", outcome, field?.label?.ifEmpty { null }, category), false, null, null)
        }
        lastTyped = Triple(before.foreground, text, now())
        return settled(call.callId, "type", refs, before, actions, awaitAction) {
            put("verified", verified)
            category?.let { put("category", it.wire) }
            authorizedBy?.let { put("authorizedBy", it) }
        }
    }

    private suspend fun scrollStep(
        call: DeviceCall,
        step: StepInput,
        refs: ScreenRefs,
        read: MacScreenRead,
        before: ScreenSnapshot,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepResult {
        val direction = step.direction?.takeIf { it in setOf("up", "down", "left", "right") }
            ?: return StepResult(failedStep(step.action, DeviceErrorCode.FAILED, "direction must be up, down, left or right"), false, null, null)
        val area = if (step.ref != null) {
            resolveTarget(refs, step, before).getOrElse {
                return StepResult(failedStep(step.action, DeviceErrorCode.FAILED, it.message), false, null, null)
            }
        } else if (step.action == "scroll") {
            before.elements.filter { it.scrollable }.maxByOrNull { (it.bounds[2] - it.bounds[0]) * (it.bounds[3] - it.bounds[1]) }
        } else {
            null
        }
        val gx = area?.centerX ?: 500
        val gy = area?.centerY ?: 500
        val px = read.originX + pixel(gx, read.width.coerceAtLeast(1))
        val py = read.originY + pixel(gy, read.height.coerceAtLeast(1))
        // `swipe` gives finger direction; `scroll` gives the content direction the agent wants to reveal.
        val scrollDir = if (step.action == "swipe") opposite(direction) else direction
        val outcome = awaitAction { actions.performScroll(call.callId, px, py, scrollDir, it) }
        if (outcome !is MacOutcome.Done) {
            return StepResult(stepOutcomeFailure(step.action, outcome), false, null, null)
        }
        return settled(call.callId, step.action, refs, before, actions, awaitAction)
    }

    private suspend fun shortcutStep(
        call: DeviceCall,
        actionName: String,
        shortcut: MacShortcut,
        refs: ScreenRefs,
        read: MacScreenRead,
        before: ScreenSnapshot,
        appLabel: String,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepResult {
        val label = (shortcut.modifiers + shortcut.key).joinToString("+")
        val category = MacT1Validation.classifyShortcutRisk(shortcut)
        val content = if (category == RiskCategory.SEND) composedText(before) else null
        val gate = authorizeStep(call, actionName, before.foreground, appLabel, category, label, content, actions, awaitAction)
        if (gate.failure != null) return StepResult(gate.failure, false, null, null)
        val outcome = awaitAction { actions.performShortcut(call.callId, shortcut.key, shortcut.modifiers, it) }
        if (outcome !is MacOutcome.Done) {
            return StepResult(stepOutcomeFailure(actionName, outcome, label, category), false, null, null)
        }
        return settled(call.callId, actionName, refs, before, actions, awaitAction) {
            put("target", label)
            category?.let { put("category", it.wire) }
            gate.authorizedBy?.let { put("authorizedBy", it) }
        }
    }

    private suspend fun waitStableStep(
        call: DeviceCall,
        step: StepInput,
        refs: ScreenRefs,
        before: ScreenSnapshot,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepResult {
        val maxWait = (step.timeoutMs ?: MacScreenBudget.WAIT_STABLE_DEFAULT_MS).coerceIn(0, MacScreenBudget.WAIT_STABLE_MAX_MS).toLong()
        val deadline = now() + maxWait
        var previousHash = before.hash
        var stableSince = now()
        var latestRead: MacScreenRead? = null
        var latestSnapshot = before
        var stable = maxWait == 0L
        while (!stable && now() < deadline) {
            delay(MacScreenBudget.POLL_MILLIS)
            val freshRead = (readScreen(call.callId, 0L, actions, awaitAction) as? ReadResult.Ok)?.read ?: break
            val freshSnapshot = refs.snapshot(MacScreenTree.toScreenRead(freshRead))
            latestRead = freshRead
            latestSnapshot = freshSnapshot
            val currentTime = now()
            if (freshSnapshot.hash == previousHash) {
                if (currentTime - stableSince >= MacScreenBudget.QUIET_MILLIS) stable = true
            } else {
                previousHash = freshSnapshot.hash
                stableSince = currentTime
            }
        }
        return StepResult(
            okStep("wait_stable") {
                put("effect", ScreenEffect.of(before, latestSnapshot))
                if (!stable) put("stable", false)
            },
            ok = true,
            afterRead = latestRead,
            afterSnapshot = latestSnapshot,
        )
    }

    private suspend fun settled(
        callId: String,
        action: String,
        refs: ScreenRefs,
        before: ScreenSnapshot,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
        extra: JsonObjectBuilder.() -> Unit = {},
    ): StepResult {
        delay(MacScreenBudget.SETTLE_MILLIS)
        val afterRead = (readScreen(callId, 0L, actions, awaitAction) as? ReadResult.Ok)?.read
        val after = afterRead?.let { refs.snapshot(MacScreenTree.toScreenRead(it)) } ?: before
        return StepResult(
            okStep(action) {
                put("effect", ScreenEffect.of(before, after))
                extra()
            },
            ok = true,
            afterRead = afterRead,
            afterSnapshot = after,
        )
    }

    private fun composedText(screen: ScreenSnapshot): String? {
        lastTyped?.let { (pkg, text, at) ->
            if (pkg == screen.foreground && now() - at < MacScreenBudget.TYPED_MEMORY_MILLIS &&
                screen.elements.any { it.editable && it.text?.trim() == text.trim() }
            ) return text
        }
        val fields = screen.elements.filter { it.editable && !it.secret && it.text != null && it.packageName == screen.foreground }
        return (fields.firstOrNull { it.node.focused } ?: fields.lastOrNull())?.text
    }

    // ---- Authorisation (Touch ID / LAContext + DeviceGrants + AppPolicy) -----------------------

    private data class StepGate(val authorizedBy: String? = null, val failure: JsonObject? = null)

    private suspend fun authorizeStep(
        call: DeviceCall,
        action: String,
        pkg: String?,
        appLabel: String,
        category: RiskCategory?,
        target: String?,
        content: String?,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): StepGate {
        val policy = policies.policy(pkg)
        return when (val decision = decideStep(policy, category) { pkg?.let { grants.consume(it, category!!, content) } }) {
            is StepDecision.Allow -> StepGate(decision.authorizedBy)
            StepDecision.Block -> StepGate(failure = failedStep(action, DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of $appLabel on this Mac", target, category))
            StepDecision.Handoff -> StepGate(
                failure = failedStep(
                    action, DeviceErrorCode.HANDOFF_REQUIRED,
                    "Paying is done by the owner only. Tell the user what is left to pay and stop here.",
                    target, category,
                ),
            )
            StepDecision.Ask -> {
                val targetPart = target?.takeIf { it.isNotBlank() }?.let { " ($it)" } ?: ""
                val reason = "Allow Agent to ${category!!.wire} in $appLabel$targetPart"
                when (val reply = awaitAction { actions.confirmSensitiveAction(call.callId, reason, it) }) {
                    is MacOutcome.Confirmed -> if (reply.approved) {
                        StepGate("owner")
                    } else {
                        StepGate(failure = failedStep(action, DeviceErrorCode.DENIED, "The owner declined on this Mac", target, category))
                    }
                    is MacOutcome.Error -> StepGate(failure = failedStep(action, reply.code, reply.message, target, category))
                    is MacOutcome.Failed -> StepGate(failure = failedStep(action, DeviceErrorCode.FAILED, reply.message, target, category))
                    else -> StepGate(failure = failedStep(action, DeviceErrorCode.DENIED, "The owner declined on this Mac", target, category))
                }
            }
        }
    }

    private suspend fun authorizeGrant(
        call: DeviceCall,
        args: JsonObject,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): DeviceCallOutcome {
        val pkg = MacT1Validation.validateBundleId(args.string("app")) ?: return invalid("app must be a valid bundle id")
        val rawAction = args.string("action")
        if (rawAction == "pay") return invalid("Payments can never be pre-authorized")
        val category = RiskCategory.of(rawAction)?.takeIf { it.grantable } ?: return invalid("action must be send, delete or submit")
        val summary = args.string("summary")?.take(300) ?: return invalid("summary is required")
        val minutes = args.int("validMinutes")?.takeIf { it in 1..1440 } ?: return invalid("validMinutes must be 1 to 1440")
        val content = (args["content"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
        if (content != null && content.length > MacScreenBudget.MAX_TEXT_LENGTH) {
            return invalid("content must be at most ${MacScreenBudget.MAX_TEXT_LENGTH} characters")
        }
        if (policies.policy(pkg) == AppPolicy.BLOCK) {
            return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of $pkg on this Mac")
        }
        val reason = "Pre-authorize Agent (${category.wire}, $pkg, ${minutes}m): $summary"
        return when (val reply = awaitAction { actions.confirmSensitiveAction(call.callId, reason, it) }) {
            is MacOutcome.Confirmed -> if (reply.approved) {
                val grant = grants.add(pkg, category, summary, content, minutes)
                DeviceCallOutcome.success(buildJsonObject {
                    put("grantId", grant.id)
                    put("app", pkg)
                    put("action", category.wire)
                    put("expiresAt", Instant.fromEpochMilliseconds(grant.expiresAt).toString())
                })
            } else {
                DeviceCallOutcome.failure(DeviceErrorCode.DENIED, "The owner declined on this Mac")
            }
            is MacOutcome.Error -> DeviceCallOutcome.failure(reply.code, reply.message)
            is MacOutcome.Failed -> invalid(reply.message)
            else -> DeviceCallOutcome.failure(DeviceErrorCode.DENIED, "The owner declined on this Mac")
        }
    }

    // ---- Apps ----------------------------------------------------------------------------------

    private suspend fun listApps(
        call: DeviceCall,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): DeviceCallOutcome {
        val query = call.string("query")?.take(200)
        return when (val outcome = awaitAction { actions.listApps(call.callId, query, it) }) {
            is MacOutcome.Apps -> DeviceCallOutcome.success(buildJsonObject {
                put("apps", buildJsonArray {
                    for (app in outcome.list.take(MacScreenBudget.MAX_APPS)) {
                        add(buildJsonObject {
                            put("package", app.bundleId)
                            put("app", app.name)
                            if (policies.policy(app.bundleId) == AppPolicy.BLOCK) put("blocked", true)
                        })
                    }
                })
            })
            is MacOutcome.Error -> DeviceCallOutcome.failure(outcome.code, outcome.message)
            is MacOutcome.Failed -> invalid(outcome.message)
            else -> invalid("The installed apps could not be listed")
        }
    }

    private suspend fun launchApp(
        call: DeviceCall,
        actions: MacDeviceActions,
        awaitAction: suspend ((MacActionReply) -> Unit) -> MacOutcome,
    ): DeviceCallOutcome {
        val rawPackage = call.string("package")
        val rawName = call.string("name")
        if ((rawPackage != null) == (rawName != null)) return invalid("Give exactly one of package or name")
        val bundleId = if (rawPackage != null) {
            MacT1Validation.validateBundleId(rawPackage) ?: return invalid("package must be a valid bundle identifier (no file paths or arguments)")
        } else {
            null
        }
        val appName = if (rawName != null) {
            MacT1Validation.validateAppName(rawName) ?: return invalid("name must be an installed application name (no file paths or arguments)")
        } else {
            null
        }
        var resolvedBundleId = bundleId
        if (resolvedBundleId == null && appName != null) {
            val apps = (awaitAction { actions.listApps(call.callId, appName, it) } as? MacOutcome.Apps)?.list.orEmpty()
            val matched = apps.firstOrNull { it.name.equals(appName, ignoreCase = true) }
                ?: apps.firstOrNull { it.name.contains(appName, ignoreCase = true) }
            if (matched != null) resolvedBundleId = matched.bundleId
        }
        if (resolvedBundleId != null && policies.policy(resolvedBundleId) == AppPolicy.BLOCK) {
            return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of $resolvedBundleId on this Mac")
        }
        return when (val outcome = awaitAction { actions.launchApp(call.callId, resolvedBundleId, if (resolvedBundleId == null) appName else null, it) }) {
            is MacOutcome.Launched -> {
                val launched = outcome.result
                if (policies.policy(launched.bundleId) == AppPolicy.BLOCK) {
                    return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of ${launched.name} on this Mac")
                }
                policies.touch(launched.bundleId, launched.name)
                DeviceCallOutcome.success(buildJsonObject {
                    put("package", launched.bundleId)
                    put("app", launched.name)
                    put("foreground", launched.foreground)
                    if (!launched.foreground && launched.frontBundleId != null) {
                        put("frontPackage", launched.frontBundleId)
                        launched.frontAppName?.let { put("frontApp", it) }
                    }
                })
            }
            is MacOutcome.Error -> DeviceCallOutcome.failure(outcome.code, outcome.message)
            is MacOutcome.Failed -> invalid(outcome.message)
            else -> invalid("The application could not be launched")
        }
    }

    // ---- Helpers -------------------------------------------------------------------------------

    private fun opposite(direction: String) = when (direction) {
        "up" -> "down"
        "down" -> "up"
        "left" -> "right"
        else -> "left"
    }

    private fun invalid(message: String) = DeviceCallOutcome.failure(DeviceErrorCode.FAILED, message)

    private fun okStep(action: String, extra: JsonObjectBuilder.() -> Unit = {}) = buildJsonObject {
        put("action", action)
        put("ok", true)
        extra()
    }

    private fun failedStep(action: String, code: String, message: String?, target: String? = null, category: RiskCategory? = null) = buildJsonObject {
        put("action", action)
        put("ok", false)
        put("code", code)
        message?.let { put("message", it) }
        target?.let { put("target", it) }
        category?.let { put("category", it.wire) }
    }

    private fun stepOutcomeFailure(action: String, outcome: MacOutcome, target: String? = null, category: RiskCategory? = null): JsonObject = when (outcome) {
        is MacOutcome.Error -> failedStep(action, outcome.code, outcome.message, target, category)
        is MacOutcome.Failed -> failedStep(action, DeviceErrorCode.FAILED, outcome.message, target, category)
        else -> failedStep(action, DeviceErrorCode.FAILED, "The action did not complete", target, category)
    }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
    private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
    private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
    private fun DeviceCall.string(key: String) = args.string(key)
    private fun DeviceCall.bool(key: String) = args.bool(key)
}
