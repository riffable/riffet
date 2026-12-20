package riffet.ui.timeline

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import riffet.contracts.AgentCall
import riffet.contracts.RiffetJson
import riffet.core.TimelineItem
import riffet.core.activeToolStates
import riffet.core.toolView

/*
 * Dedicated `agent_call` / terminal `agent_wait` row projection, ported from
 * `apps/web/src/app/session/agentCalls.tsx` (docs/AGENT-CALLS.md §6).
 */

private val PREFIXED_AGENT_TOOL = Regex("""^(?:mcp__riffet__|riffet\s*[·.:/]\s*)(agent_(?:call|wait|stop|list))$""")
private val BARE_AGENT_TOOL = Regex("""^(agent_(?:call|wait|stop|list))$""")
private val TERMINAL_CALL_STATES = setOf("completed", "failed", "cancelled")
private val READABLE_LINE_STRIP = Regex("[`*_#>]")

private fun str(element: JsonElement?): String? = (element as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun matchesBareAgentInput(name: String, data: JsonObject): Boolean {
    val rawInput = (data["rawInput"] ?: data["input"]) as? JsonObject
    if (rawInput == null || rawInput.isEmpty()) return true
    return when (name) {
        "agent_call" -> str(rawInput["prompt"]) != null || str(rawInput["agent"]) != null || str(rawInput["call"]) != null
        "agent_wait", "agent_stop" -> str(rawInput["call"]) != null
        else -> rawInput["agent"] == null || str(rawInput["agent"]) != null
    }
}

/** Identifies which Riffet agent tool a tool event represents (`agent_call`, `agent_wait`, `agent_stop`, `agent_list`). */
fun agentToolName(data: JsonObject): String? {
    for (key in listOf("toolName", "name", "title")) {
        val value = str(data[key])?.trim() ?: continue
        if (value.isEmpty()) continue
        PREFIXED_AGENT_TOOL.matchEntire(value)?.let { return it.groupValues[1] }
        BARE_AGENT_TOOL.matchEntire(value)?.let { match ->
            val name = match.groupValues[1]
            if (matchesBareAgentInput(name, data)) return name
        }
    }
    return null
}

private fun extractOutputText(element: JsonElement?): String = when (element) {
    is JsonPrimitive -> if (element.isString) element.content else ""
    is JsonArray -> buildString {
        for (item in element) {
            val obj = item as? JsonObject ?: continue
            val direct = str(obj["text"])
            if (direct != null) {
                append(direct)
            } else {
                val nested = (obj["content"] as? JsonObject)?.let { str(it["text"]) }
                if (nested != null) append(nested)
            }
        }
    }
    is JsonObject -> when (val content = element["content"]) {
        is JsonArray -> extractOutputText(content)
        is JsonObject -> str(content["text"]).orEmpty()
        else -> ""
    }
    else -> ""
}

// Complete JSON goes through RiffetJson. For a truncated tool result, only match field
// headers here. Repeating an alternation for every character of a value exhausts the
// Kotlin/Native worker stack before the matcher can reach the missing quote.
private val CALL_FIELD = Regex(""""(call|state|agent|model|answer)"\s*:\s*"""")
private const val PARTIAL_ANSWER_LENGTH = 512

private fun parseCallJsonPrefix(text: String): Map<String, String>? {
    if (text.firstOrNull { !it.isWhitespace() } != '{') return null
    val fields = mutableMapOf<String, String>()
    var cursor = 0
    while (cursor < text.length) {
        val header = CALL_FIELD.find(text, cursor) ?: break
        val key = header.groupValues[1]
        val start = header.range.last + 1
        cursor = start
        var previewEnd = start
        var units = 0
        while (cursor < text.length && text[cursor] != '"') {
            // Count an escape pair as one unit, and drop a lone trailing backslash.
            if (text[cursor] == '\\') {
                if (cursor + 1 == text.length) break
                cursor++
            }
            cursor++
            if (++units <= PARTIAL_ANSWER_LENGTH) previewEnd = cursor
        }
        val complete = cursor < text.length && text[cursor] == '"'
        if (!complete && key != "answer") break
        val raw = text.substring(start, if (complete) cursor else previewEnd)
        if (key !in fields) {
            fields[key] = if ('\\' !in raw) raw else runCatching {
                RiffetJson.instance.decodeFromString(JsonPrimitive.serializer(), "\"$raw\"").content
            }.getOrElse { if (complete) raw else raw.replace("\\n", "\n") }
        }
        if (!complete) break
        cursor++
    }
    return fields.takeIf { "call" in it || "state" in it }
}

private fun parsedOutputFields(rawOutput: JsonElement?): Map<String, String>? {
    if (rawOutput is JsonObject) {
        val structured = rawOutput["structuredContent"] as? JsonObject
        val target = structured ?: if (str(rawOutput["call"]) != null || str(rawOutput["state"]) != null) rawOutput else null
        if (target != null) {
            return buildMap {
                for (field in listOf("call", "state", "agent", "model", "answer", "mode", "branch")) {
                    str(target[field])?.let { put(field, it) }
                }
            }
        }
    }
    val text = extractOutputText(rawOutput)
    if (text.isEmpty()) return null
    val decoded = runCatching { RiffetJson.instance.parseToJsonElement(text) as? JsonObject }.getOrNull()
    if (decoded != null) {
        return buildMap {
            for (field in listOf("call", "state", "agent", "model", "answer", "mode", "branch")) {
                str(decoded[field])?.let { put(field, it) }
            }
        }
    }
    return parseCallJsonPrefix(text)
}

private fun parsedCallOutput(data: JsonObject): Map<String, String>? =
    parsedOutputFields(data["rawOutput"] ?: data["output"]) ?: parsedOutputFields(data["content"])

private fun firstReadableLine(text: String?): String? =
    text?.lineSequence()
        ?.map { it.replace(READABLE_LINE_STRIP, "").trim() }
        ?.firstOrNull { it.isNotEmpty() }

/** Whether a tool event should render as a dedicated call row outside `ToolRun`. */
fun isAgentCallRow(data: JsonObject): Boolean {
    val name = agentToolName(data) ?: return false
    if (name == "agent_call") return true
    if (name != "agent_wait") return false
    val state = parsedCallOutput(data)?.get("state") ?: return false
    return state in TERMINAL_CALL_STATES
}

/**
 * Item-level predicate for native hosts. Passing [TimelineItem.Tool.event.data] (a heterogeneous
 * [JsonObject]) across the Swift/ObjC boundary to [isAgentCallRow] forces an unconditional
 * dictionary bridge whose per-value cast can abort; reading the map here stays inside Kotlin.
 */
fun isAgentCallToolItem(item: TimelineItem.Tool): Boolean = isAgentCallRow(item.event.data)

data class AgentCallRowProjection(
    /** `"call"` or `"wait"` */
    val kind: String,
    val callId: String?,
    val prompt: String?,
    val title: String,
    /** Multi-line reply preview from the tool result when present, for optional inline expansion. */
    val answerPreview: String?,
    /** `"working" | "input-required" | "completed" | "failed" | "cancelled"` */
    val state: String,
    val backendId: String?,
    val backendProfileId: String?,
    val memberId: String?,
    val memberName: String?,
    val model: String?,
    val latest: String?,
    val mode: String?,
    val branch: String?,
    val outputAgentLabel: String?,
)

/** Projects an `agent_call` or terminal `agent_wait` tool item into a host-neutral call row model. */
fun projectAgentCallRow(
    item: TimelineItem.Tool,
    calls: List<AgentCall>,
    stale: Boolean,
): AgentCallRowProjection? {
    val data = item.event.data
    if (!isAgentCallRow(data)) return null
    val tool = agentToolName(data) ?: return null
    val kind = if (tool == "agent_wait") "wait" else "call"
    val view = toolView(item.event.base, null)
    val input = (data["rawInput"] ?: data["input"]) as? JsonObject
    val output = parsedCallOutput(data)
    val reportedCallId = output?.get("call") ?: str(input?.get("call"))
    val prompt = str(input?.get("prompt"))?.trim()?.takeIf { it.isNotEmpty() }
    val rowActive = view.status in activeToolStates && !stale

    val call = when {
        reportedCallId != null -> calls.firstOrNull { it.id == reportedCallId }
        prompt != null -> {
            val matched = calls.filter { c -> c.turns.any { it.prompt == prompt } }
            (if (rowActive) matched.lastOrNull { it.isWorking } else null) ?: matched.lastOrNull()
        }
        else -> null
    }

    val outputState = output?.get("state")
    val state = if (kind == "wait") {
        outputState ?: if (view.status == "failed") "failed" else "completed"
    } else {
        call?.state ?: if (rowActive) "working" else outputState ?: if (view.status == "failed") "failed" else "completed"
    }

    val rawAgent = str(input?.get("agent"))
    val rawMemberId = rawAgent?.takeIf { it.startsWith("member/") }?.removePrefix("member/")
    val memberId = call?.memberId ?: rawMemberId
    val backendId = call?.backendId ?: if (rawMemberId == null) rawAgent?.substringBefore('/')?.takeIf { it.isNotEmpty() } else null
    val rawAnswer = output?.get("answer")?.trim()?.takeIf { it.isNotEmpty() }
    val answerFirstLine = firstReadableLine(rawAnswer)
    val promptFirstLine = prompt?.lineSequence()?.map { it.trim() }?.firstOrNull { it.isNotEmpty() }
    val title = if (kind == "wait") {
        answerFirstLine ?: call?.title?.takeIf { it.isNotEmpty() } ?: "调用 Agent"
    } else {
        promptFirstLine ?: call?.title?.takeIf { it.isNotEmpty() } ?: "调用 Agent"
    }

    return AgentCallRowProjection(
        kind = kind,
        callId = call?.id ?: reportedCallId,
        prompt = prompt,
        title = title,
        answerPreview = rawAnswer,
        state = state,
        backendId = backendId,
        backendProfileId = call?.backendProfileId,
        memberId = memberId,
        memberName = call?.memberName,
        model = call?.model ?: output?.get("model") ?: str(input?.get("model")),
        latest = if (kind == "call" && state == "working") call?.latest?.takeIf { it.isNotEmpty() } else null,
        mode = call?.mode ?: output?.get("mode") ?: str(input?.get("mode")),
        branch = call?.branch ?: output?.get("branch"),
        outputAgentLabel = output?.get("agent"),
    )
}
