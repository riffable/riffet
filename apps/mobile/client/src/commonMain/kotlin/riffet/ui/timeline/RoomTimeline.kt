package riffet.ui.timeline

import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.AgentMention
import riffet.contracts.RiffetJson
import riffet.contracts.RoomParticipant
import riffet.contracts.RoomParticipantRole
import riffet.contracts.RoomTurn
import riffet.contracts.Session
import riffet.contracts.WorkbenchEvent
import riffet.contracts.parseLeadingAgentMentions
import riffet.core.AssistantPhase
import riffet.core.ProjectedEvent
import riffet.core.TimelineItem

/*
 * Multi-participant room timeline rules ported from `apps/web/src/app/session/roomTimeline.ts` and
 * `apps/web/src/app/terminal/useNativeSendCommands.ts`. Pure functions shared by macOS, iOS and
 * Android so guest context disclosures, leading `@` routing, and interleaved guest turns stay
 * identical across all clients.
 */

/** Kind of server-injected `<room_*>` context block prepended to a participant's prompt. */
enum class RoomEnvelopeKind(val tag: String) {
    BRIEF("room_brief"),
    HISTORY("room_history"),
    UPDATES("room_updates"),
    NOTE("room_note"),
}

/** One parsed `<room_*>` block extracted from the head of a user message. */
data class RoomEnvelopeSection(
    val kind: RoomEnvelopeKind,
    val content: String,
)

/** Result of splitting server-injected `<room_*>` blocks from the user's actual prompt text. */
data class ParsedRoomEnvelope(
    val sections: List<RoomEnvelopeSection>,
    val body: String,
) {
    val hasSections: Boolean get() = sections.isNotEmpty()
    val totalChars: Int get() = sections.sumOf { it.content.length }
}

private val ROOM_ENVELOPE_TAGS = listOf(
    "<room_brief>" to (RoomEnvelopeKind.BRIEF to "</room_brief>"),
    "<room_history>" to (RoomEnvelopeKind.HISTORY to "</room_history>"),
    "<room_updates>" to (RoomEnvelopeKind.UPDATES to "</room_updates>"),
    "<room_note>" to (RoomEnvelopeKind.NOTE to "</room_note>"),
)

/**
 * Splits consecutive leading `<room_brief>`, `<room_history>`, `<room_updates>` and `<room_note>`
 * blocks from the user's prompt text (`roomTimeline.ts#parseRoomEnvelope`).
 * Empty/whitespace-only blocks are consumed from the envelope without producing empty sections.
 */
fun parseRoomEnvelope(text: String): ParsedRoomEnvelope {
    val sections = mutableListOf<RoomEnvelopeSection>()
    var offset = 0
    while (offset < text.length) {
        var matchedOpen: String? = null
        var matchedKind: RoomEnvelopeKind? = null
        var matchedClose: String? = null
        for ((openTag, pair) in ROOM_ENVELOPE_TAGS) {
            if (text.startsWith(openTag, startIndex = offset)) {
                matchedOpen = openTag
                matchedKind = pair.first
                matchedClose = pair.second
                break
            }
        }
        if (matchedOpen == null || matchedKind == null || matchedClose == null) break
        val contentStart = offset + matchedOpen.length
        val closeIndex = text.indexOf(matchedClose, startIndex = contentStart)
        if (closeIndex < 0) break
        val content = text.substring(contentStart, closeIndex).trim()
        if (content.isNotEmpty()) {
            sections.add(RoomEnvelopeSection(kind = matchedKind, content = content))
        }
        offset = closeIndex + matchedClose.length
        while (offset < text.length && text[offset].isWhitespace()) offset += 1
    }
    return ParsedRoomEnvelope(sections = sections, body = text.substring(offset))
}

fun stripRoomEnvelope(text: String): String = parseRoomEnvelope(text).body

/** Returns whether [mention] names the conversation's main Agent/member (`useNativeSendCommands.ts#isMainMention`). */
fun isMainParticipantMention(session: Session, mention: AgentMention): Boolean {
    if (session.agentMemberId != null) return mention.memberId == session.agentMemberId
    if (mention.memberId != null) return false
    if (mention.backendId != session.agent) return false
    if (!mention.backendProfileId.isNullOrEmpty() && !session.backendProfileId.isNullOrEmpty() &&
        mention.backendProfileId != session.backendProfileId
    ) return false
    if (!mention.model.isNullOrEmpty() && mention.model != session.model) return false
    return true
}

/** Resolved multi-participant room send payload when leading `@` mentions address guest participants. */
data class RoomSendRoute(
    val text: String,
    val prompt: String,
    val targets: List<AgentMention>,
    val inlineAgents: List<AgentMention>,
    val includeMain: Boolean,
)

/**
 * Decides whether a composer send routes to the multi-participant room endpoint instead of the
 * main Agent's normal send path (`useNativeSendCommands.ts`).
 *
 * Returns `null` when the send stays on the single-Agent path: slash commands, attachments,
 * non-agent context references, no leading mentions, or leading mentions targeting only the main Agent.
 */
fun resolveRoomSendRoute(
    session: Session,
    text: String,
    mentions: List<AgentMention>,
    hasSlashDestination: Boolean = false,
    hasAttachments: Boolean = false,
    hasNonAgentContext: Boolean = false,
    resolveLabel: (AgentMention) -> String = { it.label ?: it.memberId ?: it.backendId },
): RoomSendRoute? {
    if (hasSlashDestination || hasAttachments || hasNonAgentContext || mentions.isEmpty()) return null
    val parsed = parseLeadingAgentMentions(text, mentions, resolveLabel)
    if (parsed.leading.isEmpty()) return null
    val guestTargets = parsed.leading.filterNot { isMainParticipantMention(session, it) }
    if (guestTargets.isEmpty()) return null
    val includeMain = parsed.leading.any { isMainParticipantMention(session, it) }
    return RoomSendRoute(
        text = text,
        prompt = parsed.prompt,
        targets = parsed.leading,
        inlineAgents = parsed.inline,
        includeMain = includeMain,
    )
}

/** Swift-friendly overload without default arguments or a trailing lambda. */
fun resolveRoomSendRoute(
    session: Session,
    text: String,
    mentions: List<AgentMention>,
    hasSlashDestination: Boolean,
    hasAttachments: Boolean,
    hasNonAgentContext: Boolean,
): RoomSendRoute? = resolveRoomSendRoute(
    session = session,
    text = text,
    mentions = mentions,
    hasSlashDestination = hasSlashDestination,
    hasAttachments = hasAttachments,
    hasNonAgentContext = hasNonAgentContext,
    resolveLabel = { it.label ?: it.memberId ?: it.backendId },
)

/** Presentation identity of one speaker in a multi-participant room timeline. */
data class RoomSpeakerIdentity(
    val label: String,
    val backendId: String,
    val memberId: String? = null,
    val model: String? = null,
    val seatSessionId: String,
    val role: RoomParticipantRole = RoomParticipantRole.GUEST,
)

/** Resolves display identity for [turn], enriching with matching [participants] metadata when available. */
fun roomSpeakerIdentity(
    turn: RoomTurn,
    participants: List<RoomParticipant> = emptyList(),
): RoomSpeakerIdentity {
    val participant = participants.firstOrNull {
        it.id == turn.participantId || it.seatSessionId == turn.seatSessionId
    }
    return RoomSpeakerIdentity(
        label = turn.speakerLabel.ifBlank { participant?.label ?: turn.backendId },
        backendId = turn.backendId.ifBlank { participant?.backendId ?: turn.backendId },
        memberId = turn.memberId ?: participant?.memberId,
        model = turn.model ?: participant?.model,
        seatSessionId = turn.seatSessionId,
        role = participant?.role ?: RoomParticipantRole.GUEST,
    )
}

/** Returns whether [item] is an interleaved guest room turn synthesized by [mergeRoomTurnsIntoTimeline]. */
fun isRoomTurnItem(item: TimelineItem): Boolean =
    item is TimelineItem.Assistant && item.event.type == "room_turn" && item.event.data["roomTurn"] is JsonObject

/** Extracts the [RoomTurn] carried on a room-turn [TimelineItem], or `null` for ordinary items. */
fun roomTurnOf(item: TimelineItem): RoomTurn? {
    if (!isRoomTurnItem(item)) return null
    val raw = item.event.data["roomTurn"] ?: return null
    return runCatching { RiffetJson.instance.decodeFromJsonElement(RoomTurn.serializer(), raw) }.getOrNull()
}

/** Extracts leading mentions attached to a synthetic `room_user` prompt item, if any. */
fun roomUserMentionsOf(item: TimelineItem): List<AgentMention> {
    if (item !is TimelineItem.User || item.event.type != "room_user") return emptyList()
    val raw = item.event.data["mentions"] as? JsonArray ?: return emptyList()
    return runCatching {
        RiffetJson.instance.decodeFromJsonElement(ListSerializer(AgentMention.serializer()), raw)
    }.getOrDefault(emptyList())
}

private data class RoomMessageGroup(
    val messageId: String,
    val createdAt: String,
    val userText: String,
    val mentions: List<AgentMention>,
    val afterMainRunId: String?,
    val turns: MutableList<RoomTurn>,
)

private fun groupRoomTurns(turns: List<RoomTurn>): List<RoomMessageGroup> {
    val byMessage = LinkedHashMap<String, RoomMessageGroup>()
    for (turn in turns) {
        val group = byMessage.getOrPut(turn.messageId) {
            RoomMessageGroup(
                messageId = turn.messageId,
                createdAt = turn.createdAt,
                userText = turn.userText,
                mentions = turn.mentions,
                afterMainRunId = turn.afterMainRunId,
                turns = mutableListOf(),
            )
        }
        group.turns.add(turn)
    }
    return byMessage.values.toList()
}

private fun syntheticRoomEvent(
    id: String,
    type: String,
    roomSessionId: String,
    data: JsonObject,
    createdAt: String,
    turnKey: String,
): ProjectedEvent {
    val base = WorkbenchEvent(
        sequence = -1L,
        sessionId = roomSessionId,
        type = type,
        data = data,
        createdAt = createdAt,
    )
    return ProjectedEvent(
        base = base,
        projectionKey = id,
        sourceEvents = emptyList(),
        turn = turnKey,
    )
}

private fun groupToItems(group: RoomMessageGroup, hasMainRunForSameMessage: Boolean): List<TimelineItem> {
    val items = mutableListOf<TimelineItem>()
    val roomSessionId = group.turns.firstOrNull()?.roomSessionId.orEmpty()
    // When main was also addressed in the same multi-mention message (`room-main-<messageId>`),
    // the main conversation already renders the user's message bubble.
    if (!hasMainRunForSameMessage) {
        val userKey = "room-user:${group.messageId}"
        val userData = buildJsonObject {
            put("roomMessageId", group.messageId)
            if (roomSessionId.isNotEmpty()) put("roomSessionId", roomSessionId)
            if (group.mentions.isNotEmpty()) {
                put(
                    "mentions",
                    RiffetJson.instance.encodeToJsonElement(
                        ListSerializer(AgentMention.serializer()),
                        group.mentions,
                    ),
                )
            }
        }
        items.add(
            TimelineItem.User(
                key = userKey,
                text = group.userText,
                attachments = emptyList(),
                event = syntheticRoomEvent(
                    id = userKey,
                    type = "room_user",
                    roomSessionId = roomSessionId,
                    data = userData,
                    createdAt = group.createdAt,
                    turnKey = "room:${group.messageId}",
                ),
            ),
        )
    }
    for (turn in group.turns) {
        val body = turn.answerText ?: turn.draftText ?: ""
        val turnKey = "room-turn:${turn.id}"
        val turnJson: JsonElement = RiffetJson.instance.encodeToJsonElement(RoomTurn.serializer(), turn)
        val turnData = buildJsonObject {
            put("roomTurn", turnJson)
            put("roomSessionId", turn.roomSessionId)
            if (turn.completedAt != null) put("lastAt", JsonPrimitive(turn.completedAt))
        }
        items.add(
            TimelineItem.Assistant(
                key = turnKey,
                text = body,
                phase = AssistantPhase.FINAL_ANSWER,
                event = syntheticRoomEvent(
                    id = turnKey,
                    type = "room_turn",
                    roomSessionId = turn.roomSessionId,
                    data = turnData,
                    createdAt = turn.createdAt,
                    turnKey = turnKey,
                ),
            ),
        )
    }
    return items
}

private fun itemTimestampMillis(item: TimelineItem): Long = instantMillis(item.event.createdAt) ?: 0L

/**
 * Interleaves guest room turns into the main conversation's timeline in chronological order,
 * anchoring each group after the main run that preceded it when timestamps are close
 * (`roomTimeline.ts#mergeRoomTurnsIntoTimeline`).
 *
 * Returns the original [timeline] reference unchanged when [turns] is empty.
 */
fun mergeRoomTurnsIntoTimeline(timeline: List<TimelineItem>, turns: List<RoomTurn>): List<TimelineItem> {
    if (turns.isEmpty()) return timeline

    val groups = groupRoomTurns(turns)
    val mainMessageIds = HashSet<String>()
    val lastIndexByRunId = HashMap<String, Int>()

    for (i in timeline.indices) {
        val item = timeline[i]
        if (item is TimelineItem.User) {
            val commandId = item.run?.commandId
            if (commandId != null && commandId.startsWith("room-main-")) {
                mainMessageIds.add(commandId.removePrefix("room-main-"))
            }
        }
        val runId = item.event.runId ?: (item as? TimelineItem.User)?.run?.id
        if (!runId.isNullOrEmpty()) lastIndexByRunId[runId] = i
    }

    val insertions = HashMap<Int, MutableList<TimelineItem>>()
    fun pushAt(index: Int, groupItems: List<TimelineItem>) {
        insertions.getOrPut(index) { mutableListOf() }.addAll(groupItems)
    }

    for (group in groups) {
        val hasMainTwin = group.messageId in mainMessageIds
        val groupItems = groupToItems(group, hasMainTwin)
        val groupAt = instantMillis(group.createdAt)

        if (hasMainTwin) {
            // Anchor right after the twin main turn finishes (or right after its user bubble if still running).
            val twinCommandId = "room-main-${group.messageId}"
            val twinUserIdx = timeline.indexOfFirst { it is TimelineItem.User && it.run?.commandId == twinCommandId }
            if (twinUserIdx >= 0) {
                var endIdx = twinUserIdx + 1
                while (endIdx < timeline.size && timeline[endIdx] !is TimelineItem.User) endIdx += 1
                pushAt(endIdx, groupItems)
                continue
            }
        }

        var anchorIndex = -1
        if (group.afterMainRunId != null) {
            lastIndexByRunId[group.afterMainRunId]?.let { anchorIndex = it + 1 }
        }

        // Find the first user turn that strictly starts after `group.createdAt`, starting from anchor.
        var insertAt = timeline.size
        val startSearch = maxOf(0, anchorIndex)
        if (groupAt != null) {
            for (i in startSearch until timeline.size) {
                val item = timeline[i]
                if (item is TimelineItem.User && itemTimestampMillis(item) > groupAt) {
                    insertAt = i
                    break
                }
            }
        }
        pushAt(insertAt, groupItems)
    }

    val merged = ArrayList<TimelineItem>(timeline.size + turns.size + groups.size)
    for (i in 0..timeline.size) {
        insertions[i]?.let { merged.addAll(it) }
        if (i < timeline.size) merged.add(timeline[i])
    }
    return merged
}
