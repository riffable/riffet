package riffet.android

import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import riffet.contracts.DEVICE_BUDGET_SCREEN_TARGET_CHARS
import riffet.contracts.DeviceCall
import riffet.contracts.DeviceCallOutcome
import riffet.contracts.DeviceCapability
import riffet.shared.RiskClassifier
import riffet.shared.ScreenElement
import riffet.shared.ScreenRefs
import riffet.shared.ScreenSnapshot

/** Search-specific checks travel with the local expansion, never as agent-supplied fields. */
internal class ScreenBatch(val call: DeviceCall, val searchResultId: String? = null) {
    fun checkSearchInput(screen: ScreenSnapshot, field: ScreenElement) {
        val id = searchResultId ?: return
        if (field.node.submitNav || screen.elements.any { it.windowId == field.windowId && it.resourceId == id }) {
            throw ConditionFailure("SCREEN_CHANGED", "Search field changed or results appeared before input")
        }
    }
}

/** The same dial/session and eviction lifetime as the observations. Only one verified search per session. */
internal class ScreenSession {
    val refs = ScreenRefs(includeLineBreaks = true)
    private var search: LearnedSearch? = null

    suspend fun act(
        call: DeviceCall,
        version: (String) -> Long?,
        execute: suspend (ScreenBatch) -> DeviceCallOutcome,
    ): DeviceCallOutcome {
        val step = (call.args["steps"] as? JsonArray)?.singleOrNull() as? JsonObject
        val action = step?.string("action")
        if (step == null || (action != "learn_search" && action != "search")) return execute(ScreenBatch(call))
        val origin = refs.sent
        if (call.capability != DeviceCapability.SCREEN_ACT_CONDITIONAL || origin == null || refs.sentId != call.string("snapshotId")) {
            return DeviceCallOutcome.failure("SNAPSHOT_EXPIRED", "Observe the screen again before searching")
        }
        val pkg = origin.foreground ?: return changed()
        val installed = version(pkg) ?: return changed()
        val template = if (action == "learn_search") {
            if (step.keys != setOf("action", "ref", "text", "resultId")) return changed()
            val field = origin.byRef[step.string("ref")]?.resourceId ?: return changed()
            val result = step.string("resultId") ?: return changed()
            if (result.length > DEVICE_BUDGET_SCREEN_TARGET_CHARS) return changed()
            LearnedSearch(UUID.randomUUID().toString(), pkg, installed, field, result)
        } else {
            if (step.keys != setOf("action", "searchId", "text")) return changed()
            search?.takeIf { it.id == step.string("searchId") } ?: return changed()
        }
        // Only reinstall the template after a complete, observed result. Cancellation also invalidates it.
        search = null
        if (call.args["observe"] != JsonPrimitive(true) || template.pkg != pkg || template.version != installed) return changed()
        val query = step["text"] as? JsonPrimitive ?: return changed()
        if (!query.isString || query.content.isBlank()) return changed()
        val ref = template.readyRef(origin) ?: return changed()
        if (action == "learn_search" && ref != step.string("ref")) return changed()
        val expanded = template.steps(ref, query)
        val outcome = execute(ScreenBatch(call.copy(args = JsonObject(call.args + ("steps" to expanded))), template.result))
        val result = outcome.result ?: return outcome
        if (!outcome.ok || "stoppedAt" in result) return outcome
        if ("observation" !in result || !template.verified(refs.sent, query.content)) {
            // Keep the delivered observation and the successful tap/input receipts.
            val completed = requireNotNull(result["steps"] as? JsonArray).dropLast(1)
            val failure = buildJsonObject {
                put("action", "wait_for")
                put("ok", false)
                put("code", "SCREEN_CHANGED")
                put("message", "Search input was applied but the result could not be verified. Observe before continuing.")
            }
            return outcome.copy(result = JsonObject(result + mapOf(
                "steps" to JsonArray(completed + listOf(failure)), "stoppedAt" to JsonPrimitive(completed.size),
            )))
        }
        search = template
        return outcome.copy(result = JsonObject(result + ("searchId" to JsonPrimitive(template.id))))
    }

    private fun changed() = DeviceCallOutcome.failure("SCREEN_CHANGED", "Search unavailable. Observe the empty search field again.")
}

/** Never retain text, labels, coordinates, node handles, grants or refs. */
private class LearnedSearch(val id: String, val pkg: String, val version: Long, val field: String, val result: String) {
    private fun editor(screen: ScreenSnapshot) = screen.elements.singleOrNull {
        it.packageName == pkg && it.resourceId == field && it.windowId == screen.topAppWindow
    }

    fun readyRef(origin: ScreenSnapshot): String? = editor(origin)?.takeIf { input ->
        input.editable && input.clickable && input.node.enabled && !input.secret && !input.node.submitNav &&
            (input.node.text.isNullOrEmpty() || input.node.showingHint) &&
            RiskClassifier.ofSubmit(input) == null && RiskClassifier.ofTap(input, origin) == null &&
            origin.elements.none { it.resourceId == result }
    }?.ref

    fun steps(ref: String, query: JsonPrimitive) = buildJsonArray {
        add(buildJsonObject {
            put("action", "tap")
            put("method", "gesture")
            put("ref", ref)
        })
        add(buildJsonObject {
            put("action", "type_when")
            put("text", query)
            putJsonObject("target") { put("resourceId", field) }
        })
        add(buildJsonObject {
            put("action", "wait_for")
            putJsonObject("target") { put("resourceId", result) }
        })
    }

    fun verified(screen: ScreenSnapshot?, query: String): Boolean {
        if (screen == null || screen.foreground != pkg) return false
        val input = editor(screen) ?: return false
        return !input.secret && !input.node.showingHint && input.node.text == query &&
            screen.elements.singleOrNull { it.packageName == pkg && it.resourceId == result }?.secret == false
    }
}
