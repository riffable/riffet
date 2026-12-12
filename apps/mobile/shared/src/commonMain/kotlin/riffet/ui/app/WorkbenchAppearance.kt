package riffet.ui.app

import kotlinx.serialization.json.JsonObject
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceErrorCode
import riffet.shared.RiffetApi

/** The device channel may change preferences only through its own mounted Riffet workbench. */
class WorkbenchAppearance(
    private val availabilityChanged: () -> Unit,
    private val canUse: (RiffetApi) -> Boolean,
) {
    private class Target(val api: RiffetApi, val apply: (JsonObject) -> DeviceCallOutcome)
    private var target: Target? = null

    private val activeTarget: Target? get() = target?.takeIf { canUse(it.api) }
    val available: Boolean get() = activeTarget != null

    internal fun bind(api: RiffetApi, apply: (JsonObject) -> DeviceCallOutcome): () -> Unit {
        val connected = Target(api, apply)
        target = connected
        availabilityChanged()
        return {
            if (target === connected) {
                target = null
                availabilityChanged()
            }
        }
    }

    fun execute(call: DeviceCall, api: RiffetApi): DeviceCallOutcome {
        val active = activeTarget
        if (active == null || active.api !== api) {
            return DeviceCallOutcome.failure(DeviceErrorCode.CAPABILITY_MISSING, "This paired Riffet workbench is unavailable")
        }
        return active.apply(call.args)
    }
}
