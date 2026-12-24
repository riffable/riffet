package riffet.cache

import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import riffet.contracts.AgentMention
import riffet.contracts.CapturedSessionReference
import riffet.contracts.NativeActivity
import riffet.contracts.NativeJob
import riffet.contracts.RiffetJson
import riffet.contracts.RowEvent
import riffet.contracts.TimelineRow

/**
 * The v3 log writer emits kind first. For its common shapes a generated decoder
 * can stream straight into fields without building a JsonObject for every row and
 * walking it twice. All other shapes use the regular forward-compatible decoder.
 * This is read-only. The wire serializer remains the sole writer of cached rows.
 */
@Serializable
private class MessageOp(val row: Message, val delete: String? = null, val id: String? = null)

@Serializable
private class Message(
    val kind: String,
    val key: String,
    val pos: Long,
    val turn: String,
    val seq: Long,
    val rev: Long,
    val runId: String? = null,
    val event: RowEvent,
    val truncated: TimelineRow.Truncated? = null,
    val text: String? = null,
    val phase: TimelineRow.Phase? = null,
    val attachments: List<TimelineRow.UserAttachment>? = null,
    val pending: TimelineRow.Pending? = null,
    val references: List<CapturedSessionReference>? = null,
    val agents: List<AgentMention>? = null,
    val senderName: String? = null,
    val job: NativeJob? = null,
    val subagent: TimelineRow.Subagent? = null,
    val activity: NativeActivity? = null,
) {
    fun decoded(): TimelineRow? {
        val body = when (kind) {
            "assistant" -> TimelineRow.Body.Assistant(text ?: return null, phase)
            "user" -> TimelineRow.Body.User(text ?: return null, attachments ?: return null, pending, references, agents, senderName)
            "tool" -> TimelineRow.Body.Tool(job, subagent, activity)
            else -> return null
        }
        return TimelineRow(key, pos, turn, seq, rev, runId, event, truncated, body)
    }
}

internal fun cachedMessage(line: String): TimelineRow? {
    if (!line.startsWith("""{"row":{"kind":"assistant",""") &&
        !line.startsWith("""{"row":{"kind":"user",""") &&
        !line.startsWith("""{"row":{"kind":"tool",""")) return null
    return try {
        val op = RiffetJson.instance.decodeFromString(MessageOp.serializer(), line)
        if (op.id == null && op.delete == null) op.row.decoded() else null
    } catch (_: SerializationException) {
        // A body unknown to this build must still round-trip as Body.Unknown.
        null
    }
}
