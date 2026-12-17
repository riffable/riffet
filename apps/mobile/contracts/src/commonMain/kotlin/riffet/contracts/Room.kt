package riffet.contracts

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.descriptors.element
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonObject

/*
 * Multi-participant room contracts ported from `packages/contracts/src/room.ts`.
 *
 * Leading `@Agent` / `@Member` mentions address those participants directly inside a shared room
 * conversation instead of injecting `agent_call` on the main Agent. Enum fields use lenient
 * serializers so a newer server's added role or turn status never breaks decoding of a room frame.
 */

@Serializable(with = RoomParticipantRoleSerializer::class)
enum class RoomParticipantRole(val wire: String) {
    MAIN("main"),
    GUEST("guest"),
    UNKNOWN(""),
}

@Serializable
data class RoomParticipant(
    val id: String,
    val roomSessionId: String,
    val seatSessionId: String,
    val role: RoomParticipantRole = RoomParticipantRole.GUEST,
    /** Keep plugin Agent IDs as strings even when this client cannot start that Agent itself. */
    val backendId: String,
    val backendProfileId: String? = null,
    val model: String? = null,
    val memberId: String? = null,
    val label: String,
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable(with = RoomTurnStatusSerializer::class)
enum class RoomTurnStatus(val wire: String) {
    RUNNING("running"),
    WAITING("waiting"),
    COMPLETED("completed"),
    FAILED("failed"),
    CANCELLED("cancelled"),
    UNKNOWN(""),
    ;

    val isActive: Boolean get() = this == RUNNING || this == WAITING
}

@Serializable
data class RoomTurn(
    val id: String,
    val roomSessionId: String,
    /** Submission id (`commandId`) shared by all turns opened from one multi-recipient send. */
    val messageId: String,
    val participantId: String,
    val seatSessionId: String,
    val seatRunId: String,
    val backendId: String,
    val model: String? = null,
    val memberId: String? = null,
    val speakerLabel: String,
    /** Raw user text including leading `@` mentions. */
    val userText: String,
    /** User text with leading addressee mentions stripped. */
    val userPrompt: String,
    val mentions: List<AgentMention> = emptyList(),
    val afterMainRunId: String? = null,
    val status: RoomTurnStatus = RoomTurnStatus.UNKNOWN,
    val answerText: String? = null,
    /** Live streaming preview while [status] is `running` or `waiting`. */
    val draftText: String? = null,
    val changedFiles: List<String>? = null,
    val error: String? = null,
    val createdAt: String,
    val completedAt: String? = null,
)

@Serializable
data class RoomSnapshot(
    val participants: List<RoomParticipant> = emptyList(),
    val turns: List<RoomTurn> = emptyList(),
)

@Serializable
data class RoomSendRequest(
    val commandId: String,
    val text: String,
    val targets: List<AgentMention>,
    /** Non-leading `@` mentions kept as `agent_call` grants for the addressee(s). */
    val agents: List<AgentMention>? = null,
    /** True when the leading mentions also addressed the conversation's main Agent. */
    val includeMain: Boolean? = null,
)

@Serializable
data class RoomSendResponse(
    val turns: List<RoomTurn> = emptyList(),
    val mainRun: Run? = null,
)

@Serializable(with = RoomStreamEventSerializer::class)
sealed interface RoomStreamEvent {
    @Serializable
    @SerialName("snapshot")
    data class Snapshot(val snapshot: RoomSnapshot) : RoomStreamEvent

    @Serializable
    @SerialName("turn")
    data class Turn(val turn: RoomTurn) : RoomStreamEvent

    @Serializable
    @SerialName("participant")
    data class Participant(val participant: RoomParticipant) : RoomStreamEvent

    /** Forward-compatibility fallback for event kinds a newer server adds. */
    data class Unknown(val type: String?, val raw: JsonObject) : RoomStreamEvent
}

internal object RoomParticipantRoleSerializer : LenientEnumSerializer<RoomParticipantRole>(
    "RoomParticipantRole", RoomParticipantRole.entries, RoomParticipantRole.UNKNOWN, { it.wire },
)

internal object RoomTurnStatusSerializer : LenientEnumSerializer<RoomTurnStatus>(
    "RoomTurnStatus", RoomTurnStatus.entries, RoomTurnStatus.UNKNOWN, { it.wire },
)

internal object RoomStreamEventSerializer : KSerializer<RoomStreamEvent> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("RoomStreamEvent") {
        element<String>("type")
    }

    private val variants: Map<String, KSerializer<out RoomStreamEvent>> = mapOf(
        "snapshot" to RoomStreamEvent.Snapshot.serializer(),
        "turn" to RoomStreamEvent.Turn.serializer(),
        "participant" to RoomStreamEvent.Participant.serializer(),
    )

    override fun serialize(encoder: Encoder, value: RoomStreamEvent) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("RoomStreamEvent supports JSON only")
        when (value) {
            is RoomStreamEvent.Snapshot -> encodeDiscriminatedFrame(jsonEncoder, variants, "snapshot", value, "RoomStreamEvent")
            is RoomStreamEvent.Turn -> encodeDiscriminatedFrame(jsonEncoder, variants, "turn", value, "RoomStreamEvent")
            is RoomStreamEvent.Participant -> encodeDiscriminatedFrame(jsonEncoder, variants, "participant", value, "RoomStreamEvent")
            is RoomStreamEvent.Unknown -> jsonEncoder.encodeJsonElement(value.raw)
        }
    }

    override fun deserialize(decoder: Decoder): RoomStreamEvent {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("RoomStreamEvent supports JSON only")
        return decodeDiscriminatedFrame(jsonDecoder, variants, "RoomStreamEvent") { type, raw ->
            RoomStreamEvent.Unknown(type, raw)
        }
    }
}

/** Result of splitting `@Agent` / `@Member` mentions into leading room addressees vs inline `agent_call` grants. */
data class ParsedLeadingMentions(
    val leading: List<AgentMention>,
    val inline: List<AgentMention>,
    val prompt: String,
)

private fun isAfterMentionReject(ch: Char): Boolean =
    (ch in 'A'..'Z') || (ch in 'a'..'z') || (ch in '0'..'9') || ch == '_' || ch == '.' || ch == '-'

private fun mentionIdentityKey(mention: AgentMention): String =
    if (!mention.memberId.isNullOrEmpty()) "member:${mention.memberId}" else "backend:${mention.backendId}"

private fun defaultMentionLabel(mention: AgentMention): String =
    mention.label?.takeIf { it.isNotEmpty() }
        ?: mention.memberId?.takeIf { it.isNotEmpty() }
        ?: mention.backendId

/**
 * Splits a message's `@Agent` / `@Member` mentions into leading room addressees vs inline `agent_call`
 * references (`packages/contracts/src/room.ts#parseLeadingAgentMentions`). Only consecutive mentions
 * at the start of [text] (separated by whitespace or commas) with a non-empty prompt after them
 * become leading addressees.
 */
fun parseLeadingAgentMentions(
    text: String,
    mentions: List<AgentMention>,
    resolveLabel: (AgentMention) -> String = ::defaultMentionLabel,
): ParsedLeadingMentions {
    if (mentions.isEmpty() || text.isBlank()) {
        return ParsedLeadingMentions(emptyList(), mentions.toList(), text)
    }

    data class Candidate(val mention: AgentMention, val key: String, val label: String)

    val candidates = mentions
        .map { Candidate(it, mentionIdentityKey(it), resolveLabel(it).trim()) }
        .filter { it.label.isNotEmpty() }
        .sortedByDescending { it.label.length }

    if (candidates.isEmpty()) {
        return ParsedLeadingMentions(emptyList(), mentions.toList(), text)
    }

    val leading = mutableListOf<AgentMention>()
    val leadingKeys = HashSet<String>()
    var cursor = 0

    while (cursor < text.length) {
        var next = cursor
        while (next < text.length && text[next].isWhitespace()) next += 1
        if (leading.isNotEmpty() && next < text.length && (text[next] == ',' || text[next] == '，' || text[next] == '、')) {
            next += 1
            while (next < text.length && text[next].isWhitespace()) next += 1
        }
        if (next >= text.length || text[next] != '@') break

        var matched: Candidate? = null
        for (candidate in candidates) {
            val token = "@${candidate.label}"
            if (!text.startsWith(token, startIndex = next)) continue
            val afterIndex = next + token.length
            val after = text.getOrNull(afterIndex)
            val endsWithAsciiIdent = isAfterMentionReject(candidate.label.last())
            if (endsWithAsciiIdent && after != null && isAfterMentionReject(after)) continue
            matched = candidate
            break
        }
        if (matched == null) break

        if (leadingKeys.add(matched.key)) {
            leading.add(matched.mention)
        }
        cursor = next + 1 + matched.label.length
    }

    if (leading.isEmpty()) {
        return ParsedLeadingMentions(emptyList(), mentions.toList(), text)
    }

    var promptStart = cursor
    while (promptStart < text.length && (text[promptStart] == ' ' || text[promptStart] == '\t')) promptStart += 1
    if (promptStart < text.length && (text[promptStart] == ':' || text[promptStart] == '：' || text[promptStart] == ',' || text[promptStart] == '，')) {
        promptStart += 1
    }
    while (promptStart < text.length && text[promptStart].isWhitespace()) promptStart += 1
    val prompt = text.substring(promptStart)
    if (prompt.isBlank()) {
        return ParsedLeadingMentions(emptyList(), mentions.toList(), text)
    }

    val inline = mentions.filterNot { mentionIdentityKey(it) in leadingKeys }
    return ParsedLeadingMentions(leading, inline, prompt)
}

/** Swift-friendly overload without a trailing lambda. */
fun parseLeadingAgentMentions(text: String, mentions: List<AgentMention>): ParsedLeadingMentions =
    parseLeadingAgentMentions(text, mentions, ::defaultMentionLabel)
