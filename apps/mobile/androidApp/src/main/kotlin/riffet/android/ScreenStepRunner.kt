package riffet.android

import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import riffet.contracts.DEVICE_BUDGET_SCREEN_RECHECK_MS
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.contracts.DeviceErrorCode
import riffet.mobile.plugin.PluginSafetyRules
import riffet.mobile.plugin.PointNorm
import riffet.shared.AppPolicy
import riffet.shared.RiskCategory
import riffet.shared.RiskClassifier
import riffet.shared.ScreenEffect
import riffet.shared.ScreenElement
import riffet.shared.ScreenRead
import riffet.shared.ScreenRefs
import riffet.shared.ScreenSnapshot
import riffet.shared.pixel

private class StepOutcome(
    val json: JsonObject, val ok: Boolean, val after: ScreenSnapshot?, val submittedAt: Long? = null,
    val readRevision: Long? = null,
)

/** What the steps did so far; an owner's stop answers with these. */
private class Progress(var screen: ScreenSnapshot, val batch: ScreenBatch) {
    var submittedAt: Long? = null
    var inputInFlight = false
    var inputRevision: Long? = null
    val results = mutableListOf<JsonObject>()
}

internal suspend fun ScreenActionGate.act(
    service: RiffetAccessibilityService,
    refs: ScreenRefs,
    batch: ScreenBatch,
): DeviceCallOutcome {
    val call = batch.call
    val raw = call.args["steps"] as? JsonArray ?: return invalid("steps is required")
    if (raw.size !in 1..GATE_MAX_STEPS) return invalid("steps must list 1 to $GATE_MAX_STEPS steps")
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
    val progress = Progress(origin ?: read(service, refs).first, batch)
    var stoppedAt: Int? = null
    var readback: Pair<Long, ScreenSnapshot>? = null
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
            if (index == steps.lastIndex && outcome.ok && outcome.readRevision != null && outcome.after != null) {
                readback = outcome.readRevision to outcome.after
            }
            progress.screen.foreground?.let(::touch)
            if (!outcome.ok) {
                stoppedAt = index
                break
            }
        }
        val input = steps.singleOrNull()
        val submitted = progress.submittedAt
        val revision = progress.inputRevision
        if (stoppedAt == null && conditional && call.bool("observe") == true && origin != null &&
            input?.action == "type_when" && submitted != null && revision != null
        ) {
            fun left() = GATE_EVENT_LAG_MILLIS - (SystemClock.uptimeMillis() - submitted)
            val id = input.target?.id
            if (id != null && input.text != null && (timeLeft(call) ?: Long.MAX_VALUE) > left()) {
                readback = awaitInputEcho(service.screenRevision, revision, ::left, origin, id, input.text) {
                    if (canObserve(service, origin.foreground)) {
                        val (candidate, denied) = read(service, refs)
                        candidate.takeUnless { denied }
                    } else null
                }
            }
            val rest = left()
            if (readback == null && rest > 0 && (timeLeft(call) ?: Long.MAX_VALUE) > rest) delay(rest)
        }
    }
    if (stopped) {
        stoppedAt = progress.results.size
        val message = if (progress.inputInFlight) "Stopped after input was sent; observe before retrying"
            else "The owner stopped screen control"
        progress.results += failed(steps.getOrNull(progress.results.size)?.action ?: "", DeviceErrorCode.STOPPED, message)
    }
    currentCoroutineContext().ensureActive()
    val failedCode = stoppedAt?.let { progress.results.getOrNull(it)?.string("code") }
    val observation = refs.actionReadback(
        call.bool("observe") == true, failedCode, readback, service.screenRevision.value,
        read = {
            // A successful wait returns the snapshot that proved the condition.
            if (conditional && stoppedAt == null && steps.last().action in setOf("wait_for", "wait_change")) {
                progress.screen
            } else {
                val (current, blocked) = read(service, refs)
                current.takeUnless { blocked }
            }
        },
        allowed = { current ->
            (!conditional || current.foreground == origin?.foreground) && canObserve(service, current.foreground) &&
                current.windows.none { it.type != "ime" && policies.policy(it.packageName) == AppPolicy.BLOCK }
        },
    )?.let { fresh ->
        currentCoroutineContext().ensureActive()
        val singleTap = steps.first().action == "tap" && steps.first().ref != null &&
            (steps.size == 1 || (steps.size == 2 && steps.last().action == "wait_for"))
        val settled = steps.singleOrNull()?.action == "wait_stable" && progress.results.singleOrNull()?.bool("stable") != false
        val full = steps.last().reading != null ||
            (failedCode in setOf("SCREEN_CHANGED", "GUARD_CHANGED") && previous != null && fresh.replacedAppContent(previous)) ||
            (stoppedAt == null && when {
                conditional && origin != null && steps.singleOrNull()?.action == "scroll" &&
                    progress.results.singleOrNull()?.bool("ok") == true ->
                    fresh.byRef.keys != origin.byRef.keys
                singleTap && origin != null -> fresh.replacedAppContent(origin, steps.first().ref) ||
                    (steps.size == 1 && fresh.focusedAfterLayout(origin, steps.first().ref))
                settled && previous != null -> fresh.replacedAppContent(previous)
                else -> false
            })
        refs.observe(fresh, if (full) null else since) { fresh.foreground?.let(::appLabel)?.let { put("app", it) } }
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

private suspend fun ScreenActionGate.conditionalStep(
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
        finalReadLagMs = if (finalRead) GATE_EVENT_LAG_MILLIS else null,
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
    if (step.action == "type_when") progress.batch.checkSearchInput(ready, field)
    val resolved = step.copy(ref = field.ref)
    if (step.action == "tap_when") return tap(service, refs, call, index, resolved, ready, deadline)
    return type(service, refs, call, index, resolved, ready, deadline, progress)
}

private suspend fun ScreenActionGate.step(
    service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int,
    step: ScreenStep, before: ScreenSnapshot,
): StepOutcome {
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
            val stable = waitQuiet(GATE_QUIET_MILLIS, (step.timeoutMs ?: 3000).coerceIn(0, 10_000).toLong())
            val revision = service.screenRevision.value
            val (after, blocked) = read(service, refs)
            StepOutcome(ok(step.action) { put("effect", ScreenEffect.of(before, after)); if (!stable) put("stable", false) },
                true, after, readRevision = revision.takeUnless { blocked })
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

private fun ScreenSnapshot.tapRisk(step: ScreenStep, element: ScreenElement?): RiskCategory? {
    if (step.x != null) {
        val activity = RiffetAccessibilityService.currentPlace.value?.takeIf {
            it.packageName == foreground && it.windowId == topAppWindow
        }?.activityName
        if (PluginSafetyRules.isPaymentSurface(foreground, activity) ||
            PluginSafetyRules.hasIapPromptText(elements.map { it.label })) return RiskCategory.PAY
    }
    val risk = element?.let { RiskClassifier.ofTap(it, this) }
    // Long presses normally open menus. Payment controls always belong to the owner.
    return risk.takeUnless { step.action == "long_press" && it != RiskCategory.PAY }
}

private suspend fun ScreenActionGate.tap(
    service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int,
    step: ScreenStep, before: ScreenSnapshot, deadline: Long? = null,
): StepOutcome {
    val long = step.action == "long_press"
    val element = target(refs, step, before).getOrElse { return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, it.message), false, null) }
    val label = element?.let { it.label.ifEmpty { before.innerText(it) } }?.takeIf { it.isNotBlank() }?.take(80)
    val category = before.tapRisk(step, element)
    if (step.observedLabel != null && category != null) {
        throw ConditionFailure(DeviceErrorCode.NOT_ALLOWED, "Use a separate observed ref for a sensitive action")
    }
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
        current = target(refs, step, screen).getOrElse { return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, it.message, label, category), false, screen) }
        if (step.x != null && (element == null || current == null || current.ref != element.ref ||
            current.label != element.label || screen.innerText(current) != before.innerText(element) ||
            screen.tapRisk(step, current) != category || (category == RiskCategory.SEND && composed(screen) != content))) {
            throw ConditionFailure("SCREEN_CHANGED", "The target changed during confirmation")
        }
    }
    if (step.x != null) {
        val pkg = screen.foreground ?: throw ConditionFailure("SCREEN_CHANGED", "No foreground app for a coordinate tap")
        checkControl(service, pkg)
        if (step.ref != null && screen.at(step.x, requireNotNull(step.y))?.ref != step.ref) {
            throw ConditionFailure("SCREEN_CHANGED", "The point no longer matches the requested control")
        }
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
            (step.gestureField != null && (!handle.isEditable || !service.canTouchNode(handle, button, screen))) ||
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
        service.tap((field.left + field.right) / 2f, (field.top + field.bottom) / 2f, GATE_TAP_MILLIS)
    } else if (current != null && step.x == null && click(service, current, long)) {
        true
    } else {
        if (step.conditional) throw ConditionFailure(DeviceErrorCode.FAILED, "The control did not accept the click")
        val (gx, gy) = if (step.x != null && step.y != null) step.x to step.y else current!!.centerX to current.centerY
        currentCoroutineContext().ensureActive()
        service.tap(pixel(gx, screen.width).toFloat(), pixel(gy, screen.height).toFloat(), if (long) GATE_LONG_PRESS_MILLIS else GATE_TAP_MILLIS)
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

internal fun ScreenElement.matchesLiveNode(): Boolean {
    val live = node.handle as? AccessibilityNodeInfo ?: return false
    return live.refresh() && sameCheckState(live) && live.isVisibleToUser && !live.isPassword && live.window?.isActive == true &&
        live.windowId == windowId && live.packageName?.toString() == packageName && live.isEditable == editable &&
        live.viewIdResourceName == node.resourceId && live.text?.toString() == node.text &&
        live.contentDescription?.toString() == node.desc && live.isShowingHintText == node.showingHint
}

internal fun RiffetAccessibilityService.canTouchNode(
    handle: AccessibilityNodeInfo, element: ScreenElement, screen: ScreenSnapshot, tap: PointNorm? = null,
): Boolean {
    val bounds = Rect().also(handle::getBoundsInScreen)
    val node = element.node
    if (bounds.isEmpty || bounds != Rect(node.left, node.top, node.right, node.bottom) ||
        !Rect(0, 0, screen.width, screen.height).contains(bounds)) return false
    return canTouchWindow(element.windowId, bounds, screen, tap)
}

// A gesture goes to whichever window covers the point, even if that window has no nodes.
internal fun RiffetAccessibilityService.canTouchWindow(
    windowId: Int, bounds: Rect, screen: ScreenSnapshot, tap: PointNorm? = null,
): Boolean {
    for (window in windows.sortedByDescending { it.layer }) {
        if (window.id == windowId) {
            val target = Rect().also(window::getBoundsInScreen)
            return window.isActive && target.contains(bounds.centerX(), bounds.centerY()) &&
                (tap == null || target.contains(pixel(tap.x, screen.width), pixel(tap.y, screen.height)))
        }
        if (window.type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY &&
            runCatching { window.root?.packageName?.toString() }.getOrNull() == packageName
        ) continue
        val cover = Rect().also(window::getBoundsInScreen)
        if (cover.contains(bounds.centerX(), bounds.centerY())) return false
        if (tap != null && (Rect.intersects(cover, bounds) ||
                cover.contains(pixel(tap.x, screen.width), pixel(tap.y, screen.height)))) return false
    }
    return false
}

private fun canAcceptText(node: AccessibilityNodeInfo): Boolean =
    node.isEditable || node.actionList.any { it.id == AccessibilityNodeInfo.ACTION_SET_TEXT }

private fun findFocusedInput(service: RiffetAccessibilityService, pkg: String?): AccessibilityNodeInfo? {
    if (pkg == null) return null
    val focused = runCatching { service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) }.getOrNull() ?: return null
    if (!focused.refresh() || !focused.isVisibleToUser || !focused.isEnabled || focused.isPassword ||
        focused.packageName?.toString() != pkg || focused.window?.isActive != true || !canAcceptText(focused)
    ) {
        return null
    }
    return focused
}

private suspend fun ScreenActionGate.type(
    service: RiffetAccessibilityService, refs: ScreenRefs, call: DeviceCall, index: Int,
    step: ScreenStep, before: ScreenSnapshot, deadline: Long? = null, progress: Progress? = null,
): StepOutcome {
    val text = step.text ?: return StepOutcome(failed("type", DeviceErrorCode.FAILED, "text is required"), false, null)
    val field: ScreenElement?
    val node: AccessibilityNodeInfo
    if (step.ref != null) {
        field = target(refs, step, before).getOrElse { return StepOutcome(failed("type", DeviceErrorCode.FAILED, it.message), false, null) }
            ?: return StepOutcome(failed("type", DeviceErrorCode.FAILED, "No field has the input focus; give its ref"), false, null)
        val live = field.node.handle as? AccessibilityNodeInfo
            ?: return StepOutcome(failed("type", DeviceErrorCode.FAILED, "${field.ref} is not a text field"), false, null)
        if (!field.editable && (deadline != null || !live.refresh() || !canAcceptText(live))) {
            return StepOutcome(failed("type", DeviceErrorCode.FAILED, "${field.ref} is not a text field"), false, null)
        }
        node = live
    } else {
        val snapField = before.elements.firstOrNull { it.editable && it.node.focused }
        if (snapField != null) {
            field = snapField
            node = snapField.node.handle as AccessibilityNodeInfo
        } else {
            field = null
            node = if (deadline == null) {
                val waitBudget = minOf(GATE_FOCUS_WAIT_MILLIS, (timeLeft(call) ?: GATE_FOCUS_WAIT_MILLIS).coerceAtLeast(0L))
                val waitEnd = SystemClock.uptimeMillis() + waitBudget
                awaitFocusedInput(service.screenRevision, { waitEnd - SystemClock.uptimeMillis() }, GATE_POLL_MILLIS) {
                    findFocusedInput(service, before.foreground)
                }
            } else {
                null
            } ?: return StepOutcome(failed("type", DeviceErrorCode.FAILED, "No field has the input focus; give its ref"), false, null)
        }
    }
    if (deadline != null) {
        val checked = requireNotNull(field)
        if (step.gestureField != null) {
            step.guard?.checkLive(before)
            checkControl(service, requireNotNull(step.gestureField.packageName))
        }
        if (!node.refresh() || !node.isVisibleToUser || node.window?.isActive != true ||
            !node.isFocused || !node.isEditable || node.isPassword || !node.isEnabled ||
            (progress?.batch?.searchResultId != null && AndroidScreen.isUriInput(node.inputType)) ||
            node.packageName?.toString() != before.foreground || node.windowId != checked.windowId ||
            node.viewIdResourceName?.substringAfter(":id/") != checked.resourceId ||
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
    if (step.action == "type_when") progress?.inputRevision = service.screenRevision.value
    val set = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) })
    val submittedAt = if (step.conditional) SystemClock.uptimeMillis() else null
    if (!set && (step.conditional || node.isPassword || !pasteWithRestore(context, node, text))) return StepOutcome(failed(step.action, DeviceErrorCode.FAILED, "The field did not accept text"), false, null)
    progress?.inputInFlight = true
    val matched = step.conditional && node.refresh() && !node.isPassword && !node.isShowingHintText &&
        node.text?.toString() == text
    if (!matched) delay(GATE_READBACK_MILLIS)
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
        category = if (field != null) RiskClassifier.ofSubmit(field) else RiskClassifier.ofSubmitMeta(
            hint = node.hintText?.toString(),
            resourceId = node.viewIdResourceName,
            className = node.className?.toString(),
            desc = node.contentDescription?.toString(),
            submitNav = !node.isPassword && AndroidScreen.isUriInput(node.inputType),
        )
        val targetLabel = field?.let { it.hint ?: it.label.ifEmpty { null } }
            ?: node.hintText?.toString()?.takeIf { it.isNotBlank() }
            ?: node.contentDescription?.toString()?.takeIf { it.isNotBlank() }
        val gate = authorize(call, index, "type", before.foreground, category, targetLabel, text)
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

private suspend fun ScreenActionGate.move(
    service: RiffetAccessibilityService, refs: ScreenRefs, step: ScreenStep, before: ScreenSnapshot,
): StepOutcome {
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
    val done = service.swipe(pixel(from.first, w).toFloat(), pixel(from.second, h).toFloat(), pixel(to.first, w).toFloat(), pixel(to.second, h).toFloat(), GATE_SWIPE_MILLIS)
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

private suspend fun ScreenActionGate.settled(
    service: RiffetAccessibilityService, refs: ScreenRefs, step: ScreenStep, before: ScreenSnapshot,
    submittedAt: Long? = null, extra: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {},
): StepOutcome {
    val action = step.action
    // A conditional batch checks the following target instead of waiting for global quiet.
    if (submittedAt != null) return StepOutcome(ok(action, extra), true, null, submittedAt)
    val start = if (BuildConfig.BUILD_TYPE == "benchmark") SystemClock.uptimeMillis() else 0L
    delay(GATE_EVENT_LAG_MILLIS)
    val deadline = SystemClock.uptimeMillis() + GATE_SETTLE_MAX_MILLIS
    val quiet = waitQuiet(GATE_SETTLE_QUIET_MILLIS, GATE_SETTLE_MAX_MILLIS)
    val ready = if (BuildConfig.BUILD_TYPE == "benchmark") SystemClock.uptimeMillis() else 0L
    var revision = service.screenRevision.value
    var (after, blocked) = read(service, refs)
    // A popup can disappear before its destination window attaches. Only re-read
    // an empty foreground, never wait through a switch or resubmit the action.
    if (step.conditional && after.foreground == null && SystemClock.uptimeMillis() + GATE_EVENT_LAG_MILLIS <= deadline) {
        delay(GATE_EVENT_LAG_MILLIS)
        if (canObserve(service, before.foreground) && SystemClock.uptimeMillis() <= deadline) {
            revision = service.screenRevision.value
            val next = read(service, refs)
            after = next.first
            blocked = next.second
        }
    }
    if (BuildConfig.BUILD_TYPE == "benchmark") {
        android.util.Log.i("ControlStep", "waitMs=${ready - start} quiet=$quiet readMs=${SystemClock.uptimeMillis() - ready}")
    }
    return StepOutcome(ok(action) { put("effect", ScreenEffect.of(before, after)); extra() }, true, after,
        readRevision = revision.takeUnless { blocked })
}

internal suspend fun waitQuiet(quietMillis: Long, maxMillis: Long): Boolean {
    val end = SystemClock.uptimeMillis() + maxMillis
    while (true) {
        val now = SystemClock.uptimeMillis()
        val untilQuiet = quietMillis - (now - RiffetAccessibilityService.lastEventAt)
        if (untilQuiet <= 0) return true
        if (now >= end) return false
        // An intervening event can only push the quiet deadline later.
        delay(minOf(untilQuiet, end - now).coerceAtLeast(1L))
    }
}

/** After the confirmation sheet closes: wait for [pkg] to be in front again. */
private suspend fun ScreenActionGate.backTo(service: RiffetAccessibilityService, refs: ScreenRefs, pkg: String?): ScreenSnapshot {
    val end = SystemClock.uptimeMillis() + GATE_RETURN_MILLIS
    var screen = read(service, refs).first
    while (screen.foreground != pkg && SystemClock.uptimeMillis() < end) {
        delay(150)
        screen = read(service, refs).first
    }
    waitQuiet(GATE_SETTLE_QUIET_MILLIS, GATE_SETTLE_MAX_MILLIS)
    return read(service, refs).first
}
