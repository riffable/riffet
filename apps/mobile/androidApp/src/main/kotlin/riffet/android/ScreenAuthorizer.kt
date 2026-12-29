package riffet.android

import android.content.Context
import android.os.SystemClock
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceErrorCode
import riffet.shared.AppPolicy
import riffet.shared.RiskCategory
import riffet.shared.ScreenSnapshot
import riffet.shared.StepDecision
import riffet.shared.decideStep
import java.time.Instant

internal class StepGate(val authorizedBy: String? = null, val asked: Boolean = false, val failure: JsonObject? = null)

/** What a send would send: the text just typed here if the field still holds it, else the focused field's. */
internal fun ScreenActionGate.composed(screen: ScreenSnapshot): String? {
    lastTyped?.let { (pkg, text, at) ->
        if (pkg == screen.foreground && SystemClock.uptimeMillis() - at < GATE_TYPED_MEMORY_MILLIS &&
            screen.elements.any { it.editable && it.text?.trim() == text.trim() }
        ) return text
    }
    val fields = screen.elements.filter { it.editable && !it.secret && it.text != null && it.packageName == screen.foreground }
    return (fields.firstOrNull { it.node.focused } ?: fields.lastOrNull())?.text
}

/** Risk → authorisation for one step: the device's own rules, then the owner when they are needed. */
internal suspend fun ScreenActionGate.authorize(
    call: DeviceCall, index: Int, action: String, pkg: String?,
    category: RiskCategory?, target: String?, content: String?,
): StepGate {
    val policy = policies.policy(pkg)
    return when (val decision = decideStep(policy, category) { pkg?.let { grants.consume(it, category!!, content) } }) {
        is StepDecision.Allow -> StepGate(decision.authorizedBy)
        StepDecision.Block -> StepGate(failure = failed(action, DeviceErrorCode.NOT_ALLOWED, "The owner blocks control of this app", target, category))
        StepDecision.Handoff -> {
            DeviceNotices.handoff(context, pkg, pkg?.let(::appLabel), target)
            StepGate(failure = failed(action, DeviceErrorCode.HANDOFF_REQUIRED, "Paying is done by the owner only. The phone notified them; tell the user what is left to pay and stop here.", target, category))
        }
        StepDecision.Ask -> {
            val request = ConfirmRequest(category!!, pkg, pkg?.let(::appLabel) ?: pkg, target, content, summary = null, validMinutes = null)
            val answer = RiffetAccessibilityService.ownerTurn {
                DeviceRequests.await(context, "${call.callId}/$index", DeviceAction.Confirm(request), request.title(context), request.app, timeLeft(call), direct = true)
            }
            when (answer) {
                is DeviceActionResult.Done -> StepGate("owner", asked = true)
                DeviceActionResult.Denied -> StepGate(failure = failed(action, DeviceErrorCode.DENIED, "The owner declined on the device", target, category))
                is DeviceActionResult.Failed -> StepGate(failure = failed(action, DeviceErrorCode.FAILED, answer.message, target, category))
            }
        }
    }
}

/** `device_authorize`: the owner confirms now, the grant covers a later step. */
internal suspend fun ScreenActionGate.authorize(call: DeviceCall, args: JsonObject): DeviceCallOutcome {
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
