package riffet.android

import android.app.KeyguardManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import android.view.accessibility.AccessibilityNodeInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DEVICE_BUDGET_SCREEN_RECHECK_MS
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.contracts.DeviceFileUpload
import riffet.shared.AppLog
import riffet.shared.AppPolicy
import riffet.shared.DeviceControl
import riffet.shared.DeviceGrants
import riffet.shared.DeviceStop
import riffet.shared.RiskCategory
import riffet.shared.RiskClassifier
import riffet.shared.ScreenEffect
import riffet.shared.ScreenElement
import riffet.shared.ScreenRead
import riffet.shared.ScreenRefs
import riffet.shared.screenObservationKey
import riffet.shared.ScreenSnapshot
import riffet.shared.StepDecision
import riffet.shared.RiffetApi
import riffet.shared.createAppPreferences
import riffet.shared.decideStep
import riffet.shared.pixel
import riffet.shared.uploadDeviceCallFile
import java.io.ByteArrayOutputStream
import java.time.Instant

/**
 * ActionGate (docs/DEVICES.md §5): the only way a call reaches the screen. Every step goes guard →
 * risk → authorisation → execute → verify, and its outcome (target, category, who authorised it)
 * goes back in the result, which the server records. The accessibility service's gestures and node
 * actions are called from nowhere else. [DeviceGate][riffet.shared.DeviceGate] in front of it has
 * already checked the switch, the capability, the stop and the lock.
 */
internal class ScreenActionGate(private val rawContext: Context) {
    private val context get() = riffet.shared.AppLanguages.localize(rawContext)
    /** One conversation's refs per session, a few sessions at a time. */
    private val sessions = object : LinkedHashMap<String, ScreenRefs>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ScreenRefs>?) = size > MAX_SESSIONS
    }
    private val lock = Mutex()
    private val grants by lazy { DeviceGrants(createAppPreferences()) }
    private val policies get() = DeviceControl.apps

    /** The last text typed and where: what a later tap on 发送 sends. */
    private var lastTyped: Triple<String?, String, Long>? = null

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

    // ---- Observe -------------------------------------------------------------------------------

    private suspend fun observe(service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
        val (snapshot, blocked) = read(service, refs)
        snapshot.foreground?.let(::touch)
        if (blocked) {
            refs.withheld()
            return DeviceCallOutcome.success(buildJsonObject {
                put("untrusted", true)
                put("blocked", true)
                snapshot.foreground?.let { put("package", it); appLabel(it)?.let { label -> put("app", label) } }
            })
        }
        var fileId: String? = null
        var secure = false
        var shotError: String? = null
        if (call.bool("includeScreenshot") == true) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                shotError = "Screenshots need Android 11 or later"
            } else {
                when (val shot = service.screenshot()) {
                    is RiffetAccessibilityService.Shot.Ok -> {
                        if (nearlyBlack(shot.bitmap)) secure = true
                        else fileId = api.uploadDeviceCallFile(call.callId, withContext(Dispatchers.Default) { jpeg(shot.bitmap) }).fileId
                        shot.bitmap.recycle()
                    }
                    RiffetAccessibilityService.Shot.Secure -> secure = true
                    is RiffetAccessibilityService.Shot.Failed -> shotError = shot.message
                }
            }
        }
        val observation = refs.observe(snapshot, call.string("since")) {
            snapshot.foreground?.let(::appLabel)?.let { put("app", it) }
            if (secure) put("secure", true)
            shotError?.let { put("screenshotError", it) }
            fileId?.let { put("fileIds", buildJsonArray { add(JsonPrimitive(it)) }) }
        }
        return DeviceCallOutcome.success(observation)
    }

    /** A read with the windows of blocked apps behind the front one left out; `blocked` when the app in front is one, whose nodes are then never sent. */
    private fun read(service: RiffetAccessibilityService, refs: ScreenRefs) = snapshot(AndroidScreen.read(service), refs)

    private fun snapshot(raw: ScreenRead, refs: ScreenRefs): Pair<ScreenSnapshot, Boolean> {
        val foreground = raw.windows.firstOrNull { it.type == "app" && it.active }?.packageName ?: raw.windows.firstOrNull { it.type == "app" }?.packageName
        // Other blocked apps' windows are left out; the app in front stays, so steps judge the real foreground.
        val visible = raw.copy(windows = raw.windows.filter { it.packageName == foreground || it.type == "ime" || policies.policy(it.packageName) != AppPolicy.BLOCK })
        return refs.snapshot(visible) to (policies.policy(foreground) == AppPolicy.BLOCK)
    }

    private fun nearlyBlack(bitmap: Bitmap): Boolean {
        for (i in 0 until 10) for (j in 0 until 10) {
            val pixel = bitmap.getPixel((bitmap.width - 1) * i / 9, (bitmap.height - 1) * j / 9)
            if (((pixel shr 16) and 0xff) + ((pixel shr 8) and 0xff) + (pixel and 0xff) > 24) return false
        }
        return true
    }

    private fun jpeg(bitmap: Bitmap): DeviceFileUpload {
        val scale = minOf(1f, SHOT_EDGE.toFloat() / maxOf(bitmap.width, bitmap.height))
        val scaled = if (scale < 1f) Bitmap.createScaledBitmap(bitmap, (bitmap.width * scale).toInt(), (bitmap.height * scale).toInt(), true) else bitmap
        val out = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 80, out)
        val upload = DeviceFileUpload("screen-${System.currentTimeMillis()}.jpg", "image/jpeg", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP), scaled.width, scaled.height)
        if (scaled !== bitmap) scaled.recycle()
        return upload
    }

    // ---- Act -----------------------------------------------------------------------------------

    private class StepOutcome(val json: JsonObject, val ok: Boolean, val after: ScreenSnapshot?, val submittedAt: Long? = null)

    /** What the steps did so far; an owner's stop answers with these. */
    private class Progress(var screen: ScreenSnapshot) {
        var submittedAt: Long? = null
        var inputInFlight = false
        val results = mutableListOf<JsonObject>()
    }

    private suspend fun act(service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall): DeviceCallOutcome {
        val raw = call.args["steps"] as? JsonArray ?: return invalid("steps is required")
        if (raw.size !in 1..MAX_STEPS) return invalid("steps must list 1 to $MAX_STEPS steps")
        val conditional = call.capability == DeviceCapability.SCREEN_ACT_CONDITIONAL
        if (!conditional && "snapshotId" in call.args) return invalid("Conditional capability required")
        val since = refs.sentId
        val previous = refs.sent
        val origin = if (conditional) previous else null
        if (conditional && (origin == null || since != call.string("snapshotId"))) {
            return DeviceCallOutcome.failure("SNAPSHOT_EXPIRED", "Observe the screen again before acting")
        }
        val steps = if (conditional) {
            try {
                conditionalSteps(call.args, raw, requireNotNull(origin))
            } catch (failure: ConditionFailure) {
                return DeviceCallOutcome.failure(failure.code, failure.message)
            } catch (_: IllegalArgumentException) {
                return invalid("Invalid conditional steps")
            }
        } else raw.map { item ->
            val o = item as? JsonObject ?: return invalid("Invalid step")
            if ("target" in o || "method" in o || "guard" in o ||
                o.string("action") in setOf("type_when", "tap_when", "wait_for", "wait_change")) return invalid("Conditional capability required")
            ScreenStep(
                action = o.string("action") ?: "", ref = o.string("ref"), x = o.int("x"), y = o.int("y"),
                text = (o["text"] as? JsonPrimitive)?.contentOrNull, submit = o.bool("submit") == true,
                direction = o.string("direction"), timeoutMs = o.int("timeoutMs"),
            )
        }
        // Conditional steps read under the revision check, including the very first match.
        val progress = Progress(origin ?: read(service, refs).first)
        var stoppedAt: Int? = null
        val stopped = stoppable {
            for ((index, step) in steps.withIndex()) {
                val outcome = try {
                    if (origin == null) step(service, refs, call, index, step, progress.screen)
                    else conditionalStep(service, refs, call, index, step, progress, origin)
                } catch (failure: ConditionFailure) {
                    StepOutcome(failed(step.action, failure.code, failure.message), false, null)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (failure: Throwable) {
                    StepOutcome(failed(step.action, DeviceErrorCode.FAILED, failure.message ?: failure::class.simpleName), false, null)
                }
                progress.submittedAt = outcome.submittedAt
                progress.results += outcome.json
                progress.screen = outcome.after ?: progress.screen
                progress.screen.foreground?.let(::touch)
                if (!outcome.ok) {
                    stoppedAt = index
                    break
                }
            }
        }
        if (stopped) {
            stoppedAt = progress.results.size
            val message = if (progress.inputInFlight) "Stopped after input was sent; observe before retrying"
                else "The owner stopped screen control"
            progress.results += failed(steps.getOrNull(progress.results.size)?.action ?: "", DeviceErrorCode.STOPPED, message)
        }
        val observation = if (call.bool("observe") == true && !stopped) {
            val (fresh, blocked) = if (conditional && stoppedAt == null &&
                (steps.last().target == null || steps.last().action in setOf("wait_for", "wait_change"))) {
                progress.screen to false
            } else read(service, refs)
            if (blocked || (conditional && (fresh.foreground != origin?.foreground || !canObserve(service, fresh.foreground)))) null
            else {
                val singleTap = steps.first().action == "tap" && steps.first().ref != null &&
                    (steps.size == 1 || (steps.size == 2 && steps.last().action == "wait_for"))
                val settled = steps.singleOrNull()?.action == "wait_stable" && progress.results.singleOrNull()?.bool("stable") != false
                val full = steps.last().reading != null || (stoppedAt == null && when {
                    singleTap && origin != null -> fresh.replacedAppContent(origin, steps.first().ref)
                    settled && previous != null -> fresh.replacedAppContent(previous)
                    else -> false
                })
                refs.observe(fresh, if (full) null else since) { fresh.foreground?.let(::appLabel)?.let { put("app", it) } }
            }
        } else {
            null
        }
        return DeviceCallOutcome.success(buildJsonObject {
            put("untrusted", true)
            progress.screen.foreground?.let { put("package", it) }
            observation?.get("snapshotId")?.let { put("snapshotId", it) }
            put("steps", JsonArray(progress.results))
            stoppedAt?.let { put("stoppedAt", it) }
            observation?.let { put("observation", it) }
        })
    }

    private suspend fun conditionalStep(
        service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int,
        step: ScreenStep, progress: Progress, origin: ScreenSnapshot,
    ): StepOutcome {
        val pkg = origin.foreground ?: throw ConditionFailure("SCREEN_CHANGED", "Missing foreground app")
        val before = progress.screen
        val finalRead = step.action == "wait_for" && progress.submittedAt != null && index == (call.args["steps"] as JsonArray).lastIndex
        fun readCurrent(raw: ScreenRead): ScreenSnapshot? {
            if (step.reading != null && raw.windows.filterNot { it.type == "system" && !it.active }
                    .singleOrNull()?.let { it.type == "app" && it.active && it.packageName == pkg } != true) {
                throw ConditionFailure("SCREEN_CHANGED", "Cannot verify a single app window")
            }
            if (finalRead && raw.awaitingAppRoot()) return null
            val current = snapshot(raw, refs).first
            if (index == 0 && current.checkedWindow(pkg) != origin.checkedWindow(pkg)) {
                throw ConditionFailure("SCREEN_CHANGED", "The observed window changed")
            }
            step.guard?.check(current)
            step.reading?.check(current, index == 0)
            return current
        }
        fun readNow(): ScreenRead {
            checkControl(service, pkg)
            return AndroidScreen.read(service)
        }
        val target = step.target
        if (target == null) {
            val initial = readNow()
            val raw = if (step.reading != null && initial.pendingOverlay(pkg)) {
                delay(DEVICE_BUDGET_SCREEN_RECHECK_MS.toLong())
                readNow()
            } else initial
            progress.screen = checkNotNull(readCurrent(raw))
            if (step.action == "scroll") {
                val area = checkedScrollArea(origin, progress.screen, step)
                val live = area.node.handle as? AccessibilityNodeInfo
                if (live == null || !area.matchesLiveNode() || !live.isEnabled || !live.isScrollable || live.isCheckable ||
                    live.className?.toString() != area.node.className) {
                    throw ConditionFailure("SCREEN_CHANGED", "The scroll container is no longer available")
                }
                checkControl(service, pkg)
                currentCoroutineContext().ensureActive()
                if (!scrollAction(area, requireNotNull(step.direction), conditional = true)) {
                    throw ConditionFailure(DeviceErrorCode.FAILED, "The control did not accept the scroll")
                }
                return settled(service, refs, step, progress.screen)
            }
            if ((call.args["steps"] as JsonArray).size == 1) checkEntry(origin, origin, step)
            return tap(service, refs, call, index, step, progress.screen)
        }
        val deadline = (progress.submittedAt ?: SystemClock.uptimeMillis()) + requireNotNull(step.timeoutMs)
        val (first, field) = target.await(
            service.screenRevision, { deadline - SystemClock.uptimeMillis() }, { readCurrent(readNow()) }, pkg,
            finalReadLagMs = if (finalRead) EVENT_LAG_MILLIS else null,
        )
        val ready = step.reading?.let { reading ->
            delay(DEVICE_BUDGET_SCREEN_RECHECK_MS.toLong())
            val last = checkNotNull(readCurrent(readNow()))
            reading.verify(first, last)
            if (SystemClock.uptimeMillis() >= deadline) throw ConditionFailure("TARGET_TIMEOUT", "Reading recheck timed out")
            last
        } ?: first
        checkControl(service, pkg)
        if (progress.submittedAt != null) {
            progress.results[index - 1] = JsonObject(progress.results.last() +
                ("effect" to JsonPrimitive(ScreenEffect.of(before, ready))))
        }
        progress.screen = ready
        if (step.action == "wait_for" || step.action == "wait_change") return StepOutcome(ok(step.action) {
            if (step.reading != null) put("verified", "stable")
        }, true, ready)
        step.gestureField?.checkInput(ready, field)
        val resolved = step.copy(ref = field.ref)
        if (step.action == "tap_when") return tap(service, refs, call, index, resolved, ready, deadline)
        return type(service, refs, call, index, resolved, ready, deadline, progress)
    }

    private fun canObserve(service: RiffetAccessibilityService, pkg: String?): Boolean =
        pkg != null && !locked() && !DeviceStop.active() && DeviceControl.allowed.value &&
            RiffetAccessibilityService.instance.value === service && policies.policy(pkg) != AppPolicy.BLOCK

    private fun checkControl(service: RiffetAccessibilityService, pkg: String) {
        if (DeviceStop.active()) throw ConditionFailure(DeviceErrorCode.STOPPED, "The owner stopped control")
        if (locked()) throw ConditionFailure(DeviceErrorCode.LOCKED, "The screen is locked")
        if (!DeviceControl.allowed.value || RiffetAccessibilityService.instance.value !== service || policies.policy(pkg) == AppPolicy.BLOCK) {
            throw ConditionFailure(DeviceErrorCode.NOT_ALLOWED, "Screen control is no longer available")
        }
    }

    private suspend fun step(service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int, step: ScreenStep, before: ScreenSnapshot): StepOutcome {
        val pkg = before.foreground
        val policy = policies.policy(pkg)
        val modifying = step.action in setOf("tap", "long_press", "type", "swipe", "scroll")
        if (modifying && policy == AppPolicy.BLOCK) {
            return StepOutcome(failed(step.action, DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of ${pkg?.let(::appLabel) ?: pkg} on this device"), false, null)
        }
        return when (step.action) {
            "back", "home", "recents", "notifications", "quick_settings" -> {
                val nav = riffet.mobile.plugin.GlobalNavAction.of(step.action)!!
                currentCoroutineContext().ensureActive()
                service.performGlobalNav(nav)
                settled(service, refs, step, before)
            }
            "wait_stable" -> {
                val stable = waitQuiet(QUIET_MILLIS, (step.timeoutMs ?: 3000).coerceIn(0, 10_000).toLong())
                val after = read(service, refs).first
                StepOutcome(ok(step.action) { put("effect", ScreenEffect.of(before, after)); if (!stable) put("stable", false) }, true, after)
            }
            "tap", "long_press" -> tap(service, refs, call, index, step, before)
            "type" -> type(service, refs, call, index, step, before)
            "swipe", "scroll" -> move(service, refs, step, before)
            else -> StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "Unknown action ${step.action}"), false, null)
        }
    }

    /** The element a step names: its ref, checked against what the agent last saw there, or the point. */
    private fun target(refs: ScreenRefs, step: ScreenStep, screen: ScreenSnapshot): Result<ScreenElement?> {
        val ref = step.ref
        if (ref != null) {
            val element = screen.byRef[ref] ?: return Result.failure(IllegalStateException("$ref is no longer on screen; observe again"))
            // A target can reuse the ref of a different row from the last observation.
            val seen = if (step.target == null) refs.sent?.byRef?.get(ref) else null
            if (seen != null && !element.editable && (seen.label != element.label ||
                (!step.conditional && refs.sent?.let { screen.sameLineBreaks(it, ref) } == false))) {
                return Result.failure(IllegalStateException("$ref now shows \"${element.label.take(40)}\" (was \"${seen.label.take(40)}\"); observe again"))
            }
            return Result.success(element)
        }
        val x = step.x ?: return Result.failure(IllegalArgumentException("Give ref or x, y"))
        val y = step.y ?: return Result.failure(IllegalArgumentException("Give ref or x, y"))
        return Result.success(screen.at(x, y))
    }

    private suspend fun tap(service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int, step: ScreenStep, before: ScreenSnapshot, deadline: Long? = null): StepOutcome {
        val long = step.action == "long_press"
        val element = target(refs, step, before).getOrElse { return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, it.message), false, null) }
        val label = element?.let { it.label.ifEmpty { before.innerText(it) } }?.takeIf { it.isNotBlank() }?.take(80)
        // A long press opens menus; what it would do is decided by the tap that follows.
        val category = if (long || element == null) null else RiskClassifier.ofTap(element, before)
        val draft = if (step.conditional && category == RiskCategory.SEND) before.sendDraft() else null
        val content = when {
            draft != null -> draft.node.text
            category == RiskCategory.SEND -> composed(before)
            else -> null
        }
        val gate = authorize(call, index, step.action, before.foreground, category, label, content)
        if (gate.failure != null) return StepOutcome(gate.failure, false, null)
        // Asking the owner covered the screen: find the target again once the app is back.
        var screen = before
        var current = element
        if (gate.asked) {
            screen = backTo(service, refs, before.foreground)
            if (screen.foreground != before.foreground) return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "${before.foreground} is no longer in front after the confirmation", label, category), false, screen)
            if (step.ref != null) current = target(refs, step, screen).getOrElse { return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, it.message, label, category), false, screen) }
        }
        if (step.conditional) {
            val origin = if (step.target == null) requireNotNull(refs.sent) else before
            val pkg = requireNotNull(origin.foreground)
            checkControl(service, pkg)
            checkEntry(origin, screen, step)
            val button = requireNotNull(current)
            val handle = button.node.handle as? AccessibilityNodeInfo
            if (handle == null || !handle.refresh() || !handle.isClickable || !handle.isEnabled ||
                !button.sameCheckState(handle) ||
                handle.packageName?.toString() != pkg || handle.windowId != button.windowId ||
                handle.viewIdResourceName != button.node.resourceId || handle.text?.toString() != button.node.text ||
                handle.contentDescription?.toString() != button.node.desc ||
                (step.target?.focused == true && !handle.isFocused) ||
                (step.target != null && gate.asked && step.target.resolve(screen, pkg)?.ref != button.ref) ||
                (step.target != null && !step.target.matchesLabel(handle.text, handle.contentDescription, handle.isShowingHintText)) ||
                (step.gestureField != null && (!handle.isEditable || !service.canTouchField(handle, button, screen))) ||
                !handle.isVisibleToUser || handle.window?.isActive != true || handle.isPassword) {
                throw ConditionFailure("SCREEN_CHANGED", "The button is no longer available")
            }
            if (screen.elements.any { it.parentRef == button.ref && it.node.checkable && !it.matchesLiveNode() }) {
                throw ConditionFailure("SCREEN_CHANGED", "The observed switch changed; observe again")
            }
            if (gate.asked && category != RiskClassifier.ofTap(button, screen)) {
                throw ConditionFailure("SCREEN_CHANGED", "The action changed during confirmation")
            }
            step.guard?.checkLive(screen)
            step.reading?.let {
                val (name, reading) = it.check(screen, true)
                if (!name.matchesLiveNode() || !reading.matchesLiveNode()) {
                    throw ConditionFailure("SCREEN_CHANGED", "The observed fields are no longer available")
                }
            }
            if (step.reading != null) checkControl(service, pkg)
            if (draft != null && !screen.sendDraft(draft).matchesLiveNode()) {
                throw ConditionFailure("SCREEN_CHANGED", "The message is no longer available")
            }
            if (deadline != null && !gate.asked && SystemClock.uptimeMillis() >= deadline) {
                throw ConditionFailure("TARGET_TIMEOUT", "The button was late")
            }
        }
        currentCoroutineContext().ensureActive()
        val done = if (step.gestureField != null) {
            val field = requireNotNull(current).node
            service.tap((field.left + field.right) / 2f, (field.top + field.bottom) / 2f, TAP_MILLIS)
        } else if (current != null && step.x == null && click(service, current, long)) {
            true
        } else {
            if (step.conditional) throw ConditionFailure(DeviceErrorCode.FAILED, "The control did not accept the click")
            val (gx, gy) = if (step.x != null && step.y != null) step.x to step.y else current!!.centerX to current.centerY
            currentCoroutineContext().ensureActive()
            service.tap(pixel(gx, screen.width).toFloat(), pixel(gy, screen.height).toFloat(), if (long) LONG_PRESS_MILLIS else TAP_MILLIS)
        }
        if (!done) return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "The system did not deliver the tap", label, category), false, null)
        val hasNextCondition = step.conditional && index < (call.args["steps"] as JsonArray).lastIndex
        return settled(service, refs, step, screen, if (hasNextCondition) SystemClock.uptimeMillis() else null) {
            label?.let { put("target", it) }
            category?.let { put("category", it.wire) }
            gate.authorizedBy?.let { put("authorizedBy", it) }
        }
    }

    /** Refresh the decision input after validating the action target, including after owner confirmation. */
    private fun ScreenGuard.checkLive(screen: ScreenSnapshot) {
        if (!check(screen).matchesLiveNode()) changed()
    }

    @Suppress("DEPRECATION") // Compare the same boolean read by AndroidScreen on all supported versions.
    private fun ScreenElement.sameCheckState(live: AccessibilityNodeInfo): Boolean =
        live.isCheckable == node.checkable && (!node.checkable || live.isChecked == node.checked)

    private fun ScreenElement.matchesLiveNode(): Boolean {
        val live = node.handle as? AccessibilityNodeInfo ?: return false
        return live.refresh() && sameCheckState(live) && live.isVisibleToUser && !live.isPassword && live.window?.isActive == true &&
            live.windowId == windowId && live.packageName?.toString() == packageName && live.isEditable == editable &&
            live.viewIdResourceName == node.resourceId && live.text?.toString() == node.text &&
            live.contentDescription?.toString() == node.desc && live.isShowingHintText == node.showingHint
    }

    private fun RiffetAccessibilityService.canTouchField(handle: AccessibilityNodeInfo, field: ScreenElement, screen: ScreenSnapshot): Boolean {
        val bounds = Rect().also(handle::getBoundsInScreen)
        val node = field.node
        if (bounds.isEmpty || bounds != Rect(node.left, node.top, node.right, node.bottom) ||
            !Rect(0, 0, screen.width, screen.height).contains(bounds)) return false
        // A gesture goes to whichever window covers the point, even if that window has no nodes.
        for (window in windows.sortedByDescending { it.layer }) {
            if (window.id == field.windowId) return window.isActive
            val cover = Rect().also(window::getBoundsInScreen)
            if (cover.contains(bounds.centerX(), bounds.centerY())) return false
        }
        return false
    }

    private suspend fun type(
        service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int,
        step: ScreenStep, before: ScreenSnapshot, deadline: Long? = null, progress: Progress? = null,
    ): StepOutcome {
        val text = step.text ?: return StepOutcome(failed("type", DeviceErrorCode.FAILED, "text is required"), false, null)
        val field = if (step.ref != null) {
            target(refs, step, before).getOrElse { return StepOutcome(failed("type", DeviceErrorCode.FAILED, it.message), false, null) }
        } else {
            before.elements.firstOrNull { it.editable && it.node.focused }
        } ?: return StepOutcome(failed("type", DeviceErrorCode.FAILED, "No field has the input focus; give its ref"), false, null)
        if (!field.editable) return StepOutcome(failed("type", DeviceErrorCode.FAILED, "${field.ref} is not a text field"), false, null)
        val node = field.node.handle as AccessibilityNodeInfo
        if (deadline != null) {
            if (step.gestureField != null) {
                step.guard?.checkLive(before)
                checkControl(service, requireNotNull(step.gestureField.packageName))
            }
            if (!node.refresh() || !node.isVisibleToUser || node.window?.isActive != true ||
                !node.isFocused || !node.isEditable || node.isPassword || !node.isEnabled ||
                node.packageName?.toString() != before.foreground || node.windowId != field.windowId ||
                node.viewIdResourceName?.substringAfter(":id/") != field.resourceId ||
                !requireNotNull(step.target).matchesLabel(node.text, node.contentDescription, node.isShowingHintText)) {
                throw ConditionFailure("SCREEN_CHANGED", "The input field changed")
            }
            val original = step.gestureField
            if (original == null) step.guard?.checkLive(before)
            else if (node.viewIdResourceName != original.node.resourceId || node.className?.toString() != original.node.className ||
                !original.sameInput(node.text?.toString(), node.isShowingHintText,
                    node.hintText?.toString(), node.contentDescription?.toString())) {
                throw ConditionFailure("SCREEN_CHANGED", "The field changed after focus")
            }
            if (SystemClock.uptimeMillis() >= deadline) throw ConditionFailure("TARGET_TIMEOUT", "The input field was late")
        } else if (!node.isFocused) {
            currentCoroutineContext().ensureActive()
            node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
        }
        currentCoroutineContext().ensureActive()
        val set = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) })
        val submittedAt = if (step.conditional) SystemClock.uptimeMillis() else null
        if (!set && (step.conditional || !paste(node, text))) return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "The field did not accept text"), false, null)
        progress?.inputInFlight = true
        val matched = step.conditional && node.refresh() && !node.isPassword && !node.isShowingHintText &&
            node.text?.toString() == text
        if (!matched) delay(READBACK_MILLIS)
        val verified = when {
            matched -> "match"
            !node.refresh() || node.isPassword -> "unknown"
            step.conditional -> if (node.text?.toString() == text && !node.isShowingHintText) "match" else "mismatch"
            node.text?.toString()?.trim() == text.trim() && !node.isShowingHintText -> "match"
            else -> "mismatch"
        }
        progress?.inputInFlight = false
        if (step.conditional && verified != "match") {
            return StepOutcome(failed(step.action, "INPUT_UNVERIFIED", "Input sent, but not verified; observe before retrying"), false, null)
        }
        lastTyped = Triple(before.foreground, text, SystemClock.uptimeMillis())
        var authorizedBy: String? = null
        var category: RiskCategory? = null
        if (step.submit) {
            category = RiskClassifier.ofSubmit(field)
            val gate = authorize(call, index, "type", before.foreground, category, field.hint ?: field.label.ifEmpty { null }, text)
            if (gate.failure != null) return StepOutcome(gate.failure, false, null)
            authorizedBy = gate.authorizedBy
            if (gate.asked) backTo(service, refs, before.foreground)
            node.refresh()
            currentCoroutineContext().ensureActive()
            val enter = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
            if (!enter) return StepOutcome(failed("type", DeviceErrorCode.FAILED, "The field has no enter action here; tap the send button instead", category = category), false, null)
        }
        return settled(service, refs, step, before, submittedAt) {
            put("verified", verified)
            category?.let { put("category", it.wire) }
            authorizedBy?.let { put("authorizedBy", it) }
        }
    }

    private suspend fun paste(node: AccessibilityNodeInfo, text: String): Boolean =
        pasteWithRestore(context, node, text)

    private suspend fun move(service: RiffetAccessibilityService, refs: ScreenRefs, step: ScreenStep, before: ScreenSnapshot): StepOutcome {
        val direction = step.direction?.takeIf { it in setOf("up", "down", "left", "right") }
            ?: return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "direction must be up, down, left or right"), false, null)
        val area = if (step.ref != null) {
            target(refs, step, before).getOrElse { return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, it.message), false, null) }
        } else if (step.action == "scroll") {
            before.elements.filter { it.scrollable }.maxByOrNull { (it.bounds[2] - it.bounds[0]) * (it.bounds[3] - it.bounds[1]) }
        } else {
            null
        }
        currentCoroutineContext().ensureActive()
        if (step.action == "scroll" && area != null && scrollAction(area, direction)) return settled(service, refs, step, before)
        // A finger moves against the content: to see what is below, swipe up.
        val finger = if (step.action == "scroll") opposite(direction) else direction
        val bounds = area?.bounds ?: listOf(100, 250, 899, 749)
        val cx = (bounds[0] + bounds[2]) / 2
        val cy = (bounds[1] + bounds[3]) / 2
        val dx = (bounds[2] - bounds[0]) * 3 / 10
        val dy = (bounds[3] - bounds[1]) * 3 / 10
        val (from, to) = when (finger) {
            "up" -> (cx to cy + dy) to (cx to cy - dy)
            "down" -> (cx to cy - dy) to (cx to cy + dy)
            "left" -> (cx + dx to cy) to (cx - dx to cy)
            else -> (cx - dx to cy) to (cx + dx to cy)
        }
        val w = before.width
        val h = before.height
        currentCoroutineContext().ensureActive()
        val done = service.swipe(pixel(from.first, w).toFloat(), pixel(from.second, h).toFloat(), pixel(to.first, w).toFloat(), pixel(to.second, h).toFloat(), SWIPE_MILLIS)
        if (!done) return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "The system did not deliver the swipe"), false, null)
        return settled(service, refs, step, before)
    }

    private fun scrollAction(element: ScreenElement, direction: String, conditional: Boolean = false): Boolean {
        val node = element.node.handle as? AccessibilityNodeInfo ?: return false
        val directional = when (direction) {
            "down" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN
            "up" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP
            "left" -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT
            else -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT
        }
        if (node.actionList.any { it.id == directional.id }) {
            val accepted = node.performAction(directional.id)
            if (accepted || conditional) return accepted
        }
        val generic = if (direction == "down" || direction == "right") AccessibilityNodeInfo.ACTION_SCROLL_FORWARD else AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
        if (conditional && node.actionList.none { it.id == generic }) return false
        return node.performAction(generic)
    }

    private fun opposite(direction: String) = when (direction) {
        "up" -> "down"
        "down" -> "up"
        "left" -> "right"
        else -> "left"
    }

    /** The node's own click, or its nearest clickable ancestor's; false leaves it to a gesture. */
    private fun click(service: RiffetAccessibilityService, element: ScreenElement, long: Boolean): Boolean {
        var node = element.node.handle as? AccessibilityNodeInfo
        var depth = 0
        while (node != null && depth < 6) {
            if (if (long) node.isLongClickable else node.isClickable) {
                return if (long) node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK) else service.clickNode(node)
            }
            node = node.parent
            depth++
        }
        return false
    }

    /** What a send would send: the text just typed here if the field still holds it, else the focused field's. */
    private fun composed(screen: ScreenSnapshot): String? {
        lastTyped?.let { (pkg, text, at) ->
            if (pkg == screen.foreground && SystemClock.uptimeMillis() - at < TYPED_MEMORY_MILLIS &&
                screen.elements.any { it.editable && it.text?.trim() == text.trim() }
            ) return text
        }
        val fields = screen.elements.filter { it.editable && !it.secret && it.text != null && it.packageName == screen.foreground }
        return (fields.firstOrNull { it.node.focused } ?: fields.lastOrNull())?.text
    }

    private suspend fun settled(service: RiffetAccessibilityService, refs: ScreenRefs, step: ScreenStep, before: ScreenSnapshot, submittedAt: Long? = null, extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}): StepOutcome {
        val action = step.action
        // A conditional batch checks the following target instead of waiting for global quiet.
        if (submittedAt != null) return StepOutcome(ok(action, extra), true, null, submittedAt)
        val start = if (BuildConfig.BUILD_TYPE == "benchmark") SystemClock.uptimeMillis() else 0L
        delay(EVENT_LAG_MILLIS)
        val deadline = SystemClock.uptimeMillis() + SETTLE_MAX_MILLIS
        val quiet = waitQuiet(SETTLE_QUIET_MILLIS, SETTLE_MAX_MILLIS)
        val ready = if (BuildConfig.BUILD_TYPE == "benchmark") SystemClock.uptimeMillis() else 0L
        var after = read(service, refs).first
        // A popup can disappear before its destination window attaches. Only re-read
        // an empty foreground, never wait through a switch or resubmit the action.
        if (step.conditional && after.foreground == null && SystemClock.uptimeMillis() + EVENT_LAG_MILLIS <= deadline) {
            delay(EVENT_LAG_MILLIS)
            if (canObserve(service, before.foreground) && SystemClock.uptimeMillis() <= deadline) {
                after = read(service, refs).first
            }
        }
        if (BuildConfig.BUILD_TYPE == "benchmark") {
            android.util.Log.i("ControlStep", "waitMs=${ready - start} quiet=$quiet readMs=${SystemClock.uptimeMillis() - ready}")
        }
        return StepOutcome(ok(action) { put("effect", ScreenEffect.of(before, after)); extra() }, true, after)
    }

    private suspend fun waitQuiet(quietMillis: Long, maxMillis: Long): Boolean {
        val end = SystemClock.uptimeMillis() + maxMillis
        while (true) {
            val now = SystemClock.uptimeMillis()
            if (now - RiffetAccessibilityService.lastEventAt >= quietMillis) return true
            if (now >= end) return false
            delay(POLL_MILLIS)
        }
    }

    /** After the confirmation sheet closes: wait for [pkg] to be in front again. */
    private suspend fun backTo(service: RiffetAccessibilityService, refs: ScreenRefs, pkg: String?): ScreenSnapshot {
        val end = SystemClock.uptimeMillis() + RETURN_MILLIS
        var screen = read(service, refs).first
        while (screen.foreground != pkg && SystemClock.uptimeMillis() < end) {
            delay(150)
            screen = read(service, refs).first
        }
        waitQuiet(SETTLE_QUIET_MILLIS, SETTLE_MAX_MILLIS)
        return read(service, refs).first
    }

    // ---- Authorisation -------------------------------------------------------------------------

    private class Gate(val authorizedBy: String? = null, val asked: Boolean = false, val failure: JsonObject? = null)

    /** Risk → authorisation for one step: the device's own rules, then the owner when they are needed. */
    private suspend fun authorize(call: DeviceCall, index: Int, action: String, pkg: String?, category: RiskCategory?, target: String?, content: String?): Gate {
        val policy = policies.policy(pkg)
        return when (val decision = decideStep(policy, category) { pkg?.let { grants.consume(it, category!!, content) } }) {
            is StepDecision.Allow -> Gate(decision.authorizedBy)
            StepDecision.Block -> Gate(failure = failed(action, DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of this app", target, category))
            StepDecision.Handoff -> {
                DeviceNotices.handoff(context, pkg, pkg?.let(::appLabel), target)
                Gate(failure = failed(action, DeviceErrorCode.HANDOFF_REQUIRED, "Paying is done by the owner only. The phone notified them; tell the user what is left to pay and stop here.", target, category))
            }
            StepDecision.Ask -> {
                val request = ConfirmRequest(category!!, pkg, pkg?.let(::appLabel) ?: pkg, target, content, summary = null, validMinutes = null)
                val answer = RiffetAccessibilityService.ownerTurn {
                    DeviceRequests.await(context, "${call.callId}/$index", DeviceAction.Confirm(request), request.title(context), request.app, timeLeft(call), direct = true)
                }
                when (answer) {
                    is DeviceActionResult.Done -> Gate("owner", asked = true)
                    DeviceActionResult.Denied -> Gate(failure = failed(action, DeviceErrorCode.DENIED, "The owner declined on the device", target, category))
                    is DeviceActionResult.Failed -> Gate(failure = failed(action, DeviceErrorCode.FAILED, answer.message, target, category))
                }
            }
        }
    }

    /** `device_authorize`: the owner confirms now, the grant covers a later step. */
    private suspend fun authorize(call: DeviceCall, args: JsonObject): DeviceCallOutcome {
        val pkg = args.string("app") ?: return invalid("app is required")
        val category = RiskCategory.of(args.string("action"))?.takeIf { it.grantable } ?: return invalid("action must be send, delete or submit")
        val summary = args.string("summary") ?: return invalid("summary is required")
        val minutes = args.int("validMinutes")?.takeIf { it in 1..1440 } ?: return invalid("validMinutes must be 1 to 1440")
        val content = (args["content"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        val label = appLabel(pkg) ?: return invalid("$pkg is not installed on this device")
        if (policies.policy(pkg) == AppPolicy.BLOCK) return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of $label on this device")
        val request = ConfirmRequest(category, pkg, label, target = null, content = content, summary = summary.take(300), validMinutes = minutes)
        return when (val answer = DeviceRequests.await(context, call.callId, DeviceAction.Confirm(request), request.title(context), label, timeLeft(call), direct = true)) {
            is DeviceActionResult.Done -> {
                currentCoroutineContext().ensureActive()
                val grant = grants.add(pkg, category, summary, content, minutes)
                touch(pkg)
                DeviceCallOutcome.success(buildJsonObject {
                    put("grantId", grant.id)
                    put("app", pkg)
                    put("action", category.wire)
                    put("expiresAt", Instant.ofEpochMilli(grant.expiresAt).toString())
                })
            }
            DeviceActionResult.Denied -> DeviceCallOutcome.failure(DeviceErrorCode.DENIED, "The owner declined on the device")
            is DeviceActionResult.Failed -> DeviceCallOutcome.failure(DeviceErrorCode.FAILED, answer.message)
        }
    }

    // ---- Apps ----------------------------------------------------------------------------------

    private suspend fun launch(service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall): DeviceCallOutcome {
        val name = call.string("name")
        val pkg = call.string("package")
            ?: name?.let { n ->
                val apps = launchable()
                (apps.firstOrNull { it.second.equals(n, ignoreCase = true) } ?: apps.firstOrNull { it.second.contains(n, ignoreCase = true) })?.first
            }
            ?: return invalid(if (name != null) "No app named $name; list the apps" else "package or name is required")
        if (policies.policy(pkg) == AppPolicy.BLOCK) return DeviceCallOutcome.failure(DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of ${appLabel(pkg) ?: pkg} on this device")
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ?: return invalid("$pkg is not installed or cannot be opened")
        // A bound accessibility service may start activities from the background.
        withContext(Dispatchers.Main) {
            ensureActive()
            service.startActivity(intent)
        }
        val end = SystemClock.uptimeMillis() + LAUNCH_MILLIS
        var front = false
        while (SystemClock.uptimeMillis() < end) {
            delay(200)
            if (service.rootInActiveWindow?.packageName?.toString() == pkg) {
                front = true
                break
            }
        }
        val settleUntil = SystemClock.uptimeMillis() + SETTLE_MAX_MILLIS
        val quiet = front && waitQuiet(SETTLE_QUIET_MILLIS, SETTLE_MAX_MILLIS)
        // An app that shows for a moment and closes again (or a chooser such as a dual-app picker in
        // front of it) is not in front: judge after settling, and say what is.
        val label = appLabel(pkg) ?: pkg
        if (pkg != context.packageName) policies.touch(pkg, label)
        val changes = service.screenRevision
        val readStart = SystemClock.uptimeMillis()
        var attempts = 0
        var revision = changes.value
        val snapshot = if (quiet && call.bool("observe") == true) {
            // A failed optional read must not turn a completed launch into a retry.
            try {
                val window = awaitLaunchWindows(
                    changes, { settleUntil - SystemClock.uptimeMillis() }, EVENT_LAG_MILLIS,
                    settled = { waitQuiet(SETTLE_QUIET_MILLIS, settleUntil - SystemClock.uptimeMillis()) },
                ) {
                    if (!canObserve(service, pkg) || service.rootInActiveWindow?.packageName?.toString() != pkg) return@awaitLaunchWindows null
                    attempts++
                    AndroidScreen.read(service)
                }
                window?.let { (version, read) ->
                    revision = version
                    refs.launchSnapshot(read, pkg)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
        } else null
        currentCoroutineContext().ensureActive()
        val actual = service.rootInActiveWindow?.packageName?.toString()
        front = actual == pkg
        if (BuildConfig.BUILD_TYPE == "benchmark" && call.bool("observe") == true) {
            android.util.Log.i("ControlStep", "launchQuiet=$quiet front=$front reads=$attempts candidate=${snapshot != null} changed=${revision != changes.value} readMs=${SystemClock.uptimeMillis() - readStart}")
        }
        return DeviceCallOutcome.success(buildJsonObject {
            put("package", pkg)
            put("app", label)
            put("foreground", front)
            if (front && snapshot != null && revision == changes.value && canObserve(service, pkg) &&
                SystemClock.uptimeMillis() - RiffetAccessibilityService.lastEventAt >= SETTLE_QUIET_MILLIS) {
                put("observation", refs.observe(snapshot, null))
            }
            if (!front && actual != null) {
                put("frontPackage", actual)
                appLabel(actual)?.let { put("frontApp", it) }
            }
        })
    }

    private fun listApps(query: String?): DeviceCallOutcome {
        val apps = launchable().filter { (pkg, label) -> query == null || label.contains(query, true) || pkg.contains(query, true) }.take(MAX_APPS)
        return DeviceCallOutcome.success(buildJsonObject {
            put("apps", buildJsonArray {
                for ((pkg, label) in apps) add(buildJsonObject {
                    put("package", pkg)
                    put("app", label)
                    if (policies.policy(pkg) == AppPolicy.BLOCK) {
                        put("blocked", true)
                    } else if (pkg == query) {
                        val pm = context.packageManager
                        @Suppress("DEPRECATION")
                        val version = runCatching { pm.getPackageInfo(pkg, 0).versionName }.getOrNull()
                        version?.takeIf { it.isNotBlank() }?.let { put("versionName", it) }
                        @Suppress("DEPRECATION")
                        val installer = runCatching {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) pm.getInstallSourceInfo(pkg).installingPackageName
                            else pm.getInstallerPackageName(pkg)
                        }.getOrNull()
                        installer?.takeIf { it.isNotBlank() && policies.policy(it) != AppPolicy.BLOCK }
                            ?.let { put("installerPackage", it) }
                    }
                })
            })
        })
    }

    /** Launcher apps as (package, label), by label. */
    private fun launchable(): List<Pair<String, String>> {
        val pm = context.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        @Suppress("DEPRECATION")
        return pm.queryIntentActivities(intent, 0).map { it.activityInfo.packageName to it.loadLabel(pm).toString() }
            .filter { it.first != context.packageName }.distinctBy { it.first }.sortedBy { it.second.lowercase() }
    }

    private fun appLabel(pkg: String): String? = runCatching {
        val pm = context.packageManager
        @Suppress("DEPRECATION")
        pm.getApplicationInfo(pkg, 0).loadLabel(pm).toString()
    }.getOrNull()

    /** Apps the agent worked in, for the settings list; the launcher and Riffet itself are left out. */
    private fun touch(pkg: String) {
        if (pkg == context.packageName || context.packageManager.getLaunchIntentForPackage(pkg) == null) return
        appLabel(pkg)?.let { policies.touch(pkg, it) }
    }

    // ---- Stop ----------------------------------------------------------------------------------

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
    private suspend fun stoppable(block: suspend () -> Unit): Boolean = coroutineScope {
        val started = System.currentTimeMillis()
        val work = async { block() }
        val watcher = launch { DeviceStop.until.first { it > started + 1 && DeviceStop.active() } ; work.cancel() }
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

    private fun timeLeft(call: DeviceCall): Long? = runCatching { Instant.parse(call.deadline).toEpochMilli() - System.currentTimeMillis() }.getOrNull()

    private fun invalid(message: String) = DeviceCallOutcome.failure(DeviceErrorCode.FAILED, message)

    private fun ok(action: String, extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}) = buildJsonObject {
        put("action", action)
        put("ok", true)
        extra()
    }

    private fun failed(action: String, code: String, message: String?, target: String? = null, category: RiskCategory? = null) = buildJsonObject {
        put("action", action)
        put("ok", false)
        put("code", code)
        message?.let { put("message", it) }
        target?.let { put("target", it) }
        category?.let { put("category", it.wire) }
    }

    private companion object {
        const val MAX_SESSIONS = 8
        const val MAX_STEPS = 20
        const val MAX_APPS = 300
        const val SHOT_EDGE = 1280
        const val TAP_MILLIS = 60L
        const val LONG_PRESS_MILLIS = 700L
        const val SWIPE_MILLIS = 350L
        const val QUIET_MILLIS = 500L
        const val SETTLE_QUIET_MILLIS = 300L
        const val SETTLE_MAX_MILLIS = 1500L
        const val EVENT_LAG_MILLIS = 120L
        const val POLL_MILLIS = 50L
        const val READBACK_MILLIS = 150L
        const val RETURN_MILLIS = 3000L
        const val LAUNCH_MILLIS = 5000L
        const val TYPED_MEMORY_MILLIS = 10 * 60_000L
    }
}

private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.intOrNull
private fun JsonObject.bool(key: String): Boolean? = (this[key] as? JsonPrimitive)?.booleanOrNull
private fun DeviceCall.string(key: String) = args.string(key)
private fun DeviceCall.bool(key: String) = args.bool(key)

/** What the confirmation sheet shows. [summary] and [validMinutes] are set for a pre-authorisation. */
internal data class ConfirmRequest(
    val category: RiskCategory,
    val packageName: String?,
    val app: String?,
    val target: String?,
    val content: String?,
    val summary: String?,
    val validMinutes: Int?,
) {
    val grant: Boolean get() = validMinutes != null

    fun title(context: Context): String = riffet.shared.AppLanguages.localize(context).getString(
        when (category) {
            RiskCategory.SEND -> if (grant) riffet.shared.R.string.host_device_grant_send else riffet.shared.R.string.host_device_confirm_send
            RiskCategory.DELETE -> if (grant) riffet.shared.R.string.host_device_grant_delete else riffet.shared.R.string.host_device_confirm_delete
            RiskCategory.SUBMIT -> if (grant) riffet.shared.R.string.host_device_grant_submit else riffet.shared.R.string.host_device_confirm_submit
            RiskCategory.ORDER, RiskCategory.PAY -> riffet.shared.R.string.host_device_confirm_order
        },
    )
}
