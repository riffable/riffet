package riffet.ui.timeline

import kotlinx.serialization.json.JsonObject
import riffet.contracts.AgentMention
import riffet.contracts.NativeBackendId
import riffet.contracts.RoomParticipant
import riffet.contracts.RoomParticipantRole
import riffet.contracts.RoomTurn
import riffet.contracts.RoomTurnStatus
import riffet.contracts.Run
import riffet.contracts.RunState
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionState
import riffet.contracts.WorkbenchEvent
import riffet.core.AssistantPhase
import riffet.core.ProjectedEvent
import riffet.core.TimelineItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class RoomTimelineTest {

    private fun testSession(
        backendId: NativeBackendId = NativeBackendId.CLAUDE,
        backendProfileId: String? = null,
        model: String? = "claude-sonnet-4-6",
        agentMemberId: String? = null,
    ): Session = Session(
        id = "s-room",
        projectId = "p-1",
        kind = SessionKind.NATIVE,
        title = "Room Session",
        tags = emptyList(),
        state = SessionState.IDLE,
        backendId = backendId,
        backendProfileId = backendProfileId,
        model = model,
        mode = "agent",
        createdAt = "2026-12-17T09:00:00Z",
        updatedAt = "2026-12-17T09:00:00Z",
        agentMemberId = agentMemberId,
    )

    private fun userItem(
        key: String,
        text: String,
        createdAt: String,
        runId: String? = null,
        commandId: String = "cmd-$key",
    ): TimelineItem.User {
        val run = runId?.let {
            Run(
                id = it,
                sessionId = "s-room",
                commandId = commandId,
                prompt = text,
                state = RunState.COMPLETED,
                createdAt = createdAt,
                updatedAt = createdAt,
            )
        }
        val base = WorkbenchEvent(
            sequence = 1L,
            sessionId = "s-room",
            runId = runId,
            type = "user_message",
            data = JsonObject(emptyMap()),
            createdAt = createdAt,
        )
        return TimelineItem.User(
            key = key,
            text = text,
            attachments = emptyList(),
            run = run,
            event = ProjectedEvent(base = base, projectionKey = key, sourceEvents = emptyList()),
        )
    }

    private fun assistantItem(
        key: String,
        text: String,
        createdAt: String,
        runId: String? = null,
    ): TimelineItem.Assistant {
        val base = WorkbenchEvent(
            sequence = 2L,
            sessionId = "s-room",
            runId = runId,
            type = "assistant_message",
            data = JsonObject(emptyMap()),
            createdAt = createdAt,
        )
        return TimelineItem.Assistant(
            key = key,
            text = text,
            phase = AssistantPhase.FINAL_ANSWER,
            event = ProjectedEvent(base = base, projectionKey = key, sourceEvents = emptyList()),
        )
    }

    private fun roomTurn(
        id: String,
        messageId: String,
        speakerLabel: String,
        backendId: String = "codex",
        memberId: String? = null,
        model: String? = null,
        userText: String = "@$speakerLabel review this",
        userPrompt: String = "review this",
        afterMainRunId: String? = null,
        status: RoomTurnStatus = RoomTurnStatus.COMPLETED,
        answerText: String? = "Looks good.",
        draftText: String? = null,
        createdAt: String = "2026-12-17T10:01:00Z",
        completedAt: String? = "2026-12-17T10:01:10Z",
        mentions: List<AgentMention> = listOf(AgentMention(backendId = backendId, memberId = memberId, label = speakerLabel)),
    ): RoomTurn = RoomTurn(
        id = id,
        roomSessionId = "s-room",
        messageId = messageId,
        participantId = "part-$id",
        seatSessionId = "seat-$id",
        seatRunId = "run-$id",
        backendId = backendId,
        model = model,
        memberId = memberId,
        speakerLabel = speakerLabel,
        userText = userText,
        userPrompt = userPrompt,
        mentions = mentions,
        afterMainRunId = afterMainRunId,
        status = status,
        answerText = answerText,
        draftText = draftText,
        createdAt = createdAt,
        completedAt = completedAt,
    )

    @Test
    fun parseRoomEnvelopeSplitsAllFourTagKindsAndPreservesPromptBody() {
        val raw = buildString {
            append("<room_brief>\nYou are a guest participant.\n</room_brief>\n")
            append("<room_history>\nEarlier discussion summary.\n</room_history>\n\n")
            append("<room_updates>\nCodex edited src/room.ts.\n</room_updates>\n")
            append("<room_note>\nFocus on edge cases.\n</room_note>\n\n")
            append("请检查时间线合并逻辑。")
        }

        val parsed = parseRoomEnvelope(raw)
        assertTrue(parsed.hasSections)
        assertEquals(4, parsed.sections.size)
        assertEquals(RoomEnvelopeKind.BRIEF, parsed.sections[0].kind)
        assertEquals("You are a guest participant.", parsed.sections[0].content)
        assertEquals(RoomEnvelopeKind.HISTORY, parsed.sections[1].kind)
        assertEquals("Earlier discussion summary.", parsed.sections[1].content)
        assertEquals(RoomEnvelopeKind.UPDATES, parsed.sections[2].kind)
        assertEquals("Codex edited src/room.ts.", parsed.sections[2].content)
        assertEquals(RoomEnvelopeKind.NOTE, parsed.sections[3].kind)
        assertEquals("Focus on edge cases.", parsed.sections[3].content)
        assertEquals("请检查时间线合并逻辑。", parsed.body)
        assertEquals("请检查时间线合并逻辑。", stripRoomEnvelope(raw))
        assertEquals(parsed.sections.sumOf { it.content.length }, parsed.totalChars)
    }

    @Test
    fun parseRoomEnvelopeSkipsBlankBlocksAndIgnoresMalformedOrNonLeadingTags() {
        val blankSection = "<room_brief>   \n  </room_brief>\n<room_note>Keep concise.</room_note> Answer now"
        val parsedBlank = parseRoomEnvelope(blankSection)
        assertEquals(1, parsedBlank.sections.size)
        assertEquals(RoomEnvelopeKind.NOTE, parsedBlank.sections[0].kind)
        assertEquals("Answer now", parsedBlank.body)

        val unclosed = "<room_brief>missing end tag"
        val parsedUnclosed = parseRoomEnvelope(unclosed)
        assertFalse(parsedUnclosed.hasSections)
        assertEquals(unclosed, parsedUnclosed.body)

        val midText = "Hello <room_note>inline tag</room_note>"
        val parsedMid = parseRoomEnvelope(midText)
        assertFalse(parsedMid.hasSections)
        assertEquals(midText, parsedMid.body)
    }

    @Test
    fun resolveRoomSendRouteRoutesLeadingGuestsAndDetectsMainInclusion() {
        val session = testSession(backendId = NativeBackendId.CLAUDE, model = "claude-sonnet-4-6")
        val claude = AgentMention(backendId = "claude", label = "Claude Code")
        val codex = AgentMention(backendId = "codex", label = "Codex")
        val qa = AgentMention(backendId = "claude", memberId = "qa", label = "Riffet QA")

        // Guest only -> routes to room with includeMain = false.
        val guestOnly = resolveRoomSendRoute(
            session = session,
            text = "@Codex 评估一下风险",
            mentions = listOf(codex),
        )
        assertNotNull(guestOnly)
        assertEquals(listOf(codex), guestOnly.targets)
        assertEquals(emptyList(), guestOnly.inlineAgents)
        assertFalse(guestOnly.includeMain)
        assertEquals("评估一下风险", guestOnly.prompt)

        // Main + guest leading, plus inline member -> routes to room with includeMain = true.
        val mixed = resolveRoomSendRoute(
            session = session,
            text = "@Claude Code @Codex：各自评估下，必要时问下 @Riffet QA",
            mentions = listOf(claude, codex, qa),
        )
        assertNotNull(mixed)
        assertEquals(listOf(claude, codex), mixed.targets)
        assertEquals(listOf(qa), mixed.inlineAgents)
        assertTrue(mixed.includeMain)
        assertEquals("各自评估下，必要时问下 @Riffet QA", mixed.prompt)

        // Leading main only -> stays on ordinary single-agent send path.
        val mainOnly = resolveRoomSendRoute(
            session = session,
            text = "@Claude Code 帮我重构这个函数",
            mentions = listOf(claude),
        )
        assertNull(mainOnly)

        // Attachments, slash commands, or non-agent context stay on single-agent path.
        assertNull(resolveRoomSendRoute(session, "@Codex check", listOf(codex), hasAttachments = true))
        assertNull(resolveRoomSendRoute(session, "@Codex check", listOf(codex), hasSlashDestination = true))
        assertNull(resolveRoomSendRoute(session, "@Codex check", listOf(codex), hasNonAgentContext = true))
    }

    @Test
    fun isMainParticipantMentionMatchesMemberOwnedSession() {
        val memberSession = testSession(backendId = NativeBackendId.CLAUDE, agentMemberId = "assistant")
        val sameMember = AgentMention(backendId = "claude", memberId = "assistant", label = "小助理")
        val otherMember = AgentMention(backendId = "claude", memberId = "qa", label = "Riffet QA")
        val plainBackend = AgentMention(backendId = "claude", label = "Claude Code")

        assertTrue(isMainParticipantMention(memberSession, sameMember))
        assertFalse(isMainParticipantMention(memberSession, otherMember))
        assertFalse(isMainParticipantMention(memberSession, plainBackend))
    }

    @Test
    fun mergeRoomTurnsReturnsSameReferenceWhenTurnsEmpty() {
        val base = listOf(
            userItem("u1", "hello", "2026-12-17T10:00:00Z", runId = "r1"),
            assistantItem("a1", "hi", "2026-12-17T10:00:05Z", runId = "r1"),
        )
        assertSame(base, mergeRoomTurnsIntoTimeline(base, emptyList()))
    }

    @Test
    fun mergeRoomTurnsInterleavesGuestTurnsChronologicallyWithAnchor() {
        val timeline = listOf(
            userItem("u1", "first", "2026-12-17T10:00:00Z", runId = "r1"),
            assistantItem("a1", "first reply", "2026-12-17T10:00:30Z", runId = "r1"),
            userItem("u2", "second", "2026-12-17T10:05:00Z", runId = "r2"),
            assistantItem("a2", "second reply", "2026-12-17T10:05:20Z", runId = "r2"),
        )
        val guest1 = roomTurn(
            id = "rt1",
            messageId = "msg-guest",
            speakerLabel = "Codex",
            backendId = "codex",
            afterMainRunId = "r1",
            answerText = "Codex review",
            createdAt = "2026-12-17T10:02:00Z",
        )
        val guest2 = roomTurn(
            id = "rt2",
            messageId = "msg-guest",
            speakerLabel = "Riffet QA",
            backendId = "claude",
            memberId = "qa",
            afterMainRunId = "r1",
            status = RoomTurnStatus.RUNNING,
            answerText = null,
            draftText = "Running tests...",
            createdAt = "2026-12-17T10:02:01Z",
            completedAt = null,
        )

        val merged = mergeRoomTurnsIntoTimeline(timeline, listOf(guest1, guest2))
        assertEquals(
            listOf("u1", "a1", "room-user:msg-guest", "room-turn:rt1", "room-turn:rt2", "u2", "a2"),
            merged.map { it.key },
        )

        val roomUser = merged[2] as TimelineItem.User
        assertEquals(guest1.userText, roomUser.text)
        assertEquals(guest1.mentions, roomUserMentionsOf(roomUser))

        val firstTurnItem = merged[3] as TimelineItem.Assistant
        assertTrue(isRoomTurnItem(firstTurnItem))
        assertEquals("Codex review", firstTurnItem.text)
        assertEquals(guest1, roomTurnOf(firstTurnItem))

        val secondTurnItem = merged[4] as TimelineItem.Assistant
        assertTrue(isRoomTurnItem(secondTurnItem))
        assertEquals("Running tests...", secondTurnItem.text)
        assertEquals(guest2, roomTurnOf(secondTurnItem))

        // Ordinary items never match roomTurnOf.
        assertFalse(isRoomTurnItem(merged[1]))
        assertNull(roomTurnOf(merged[1]))
    }

    @Test
    fun mergeRoomTurnsSkipsDuplicateUserBubbleWhenMainTwinExists() {
        val timeline = listOf(
            userItem("u-main", "@Claude Code @Codex compare", "2026-12-17T10:00:00Z", runId = "r-main", commandId = "room-main-m42"),
            assistantItem("a-main", "Claude comparison", "2026-12-17T10:00:15Z", runId = "r-main"),
            userItem("u-next", "next question", "2026-12-17T10:01:00Z", runId = "r-next"),
        )
        val guestTurn = roomTurn(
            id = "rt-42",
            messageId = "m42",
            speakerLabel = "Codex",
            userText = "@Claude Code @Codex compare",
            answerText = "Codex comparison",
            createdAt = "2026-12-17T10:00:01Z",
        )

        val merged = mergeRoomTurnsIntoTimeline(timeline, listOf(guestTurn))
        assertEquals(listOf("u-main", "a-main", "room-turn:rt-42", "u-next"), merged.map { it.key })

        // Verify grouped rows stay clean standalone single rows in TimelineRows.
        val rows = buildTimelineRows(merged, sessionRunning = false)
        assertEquals(listOf("u-main", "a-main", "room-turn:rt-42", "u-next"), rows.map { it.key })
    }

    @Test
    fun roomSpeakerIdentityEnrichesTurnWithParticipantMetadata() {
        val participant = RoomParticipant(
            id = "part-qa",
            roomSessionId = "s-room",
            seatSessionId = "seat-qa",
            role = RoomParticipantRole.GUEST,
            backendId = "claude",
            model = "claude-sonnet-4-6",
            memberId = "qa",
            label = "Riffet QA",
            createdAt = "2026-12-17T09:00:00Z",
            updatedAt = "2026-12-17T09:00:00Z",
        )
        val turn = roomTurn(
            id = "qa-1",
            messageId = "m-1",
            speakerLabel = "Riffet QA",
            backendId = "claude",
            memberId = null,
            model = null,
        ).copy(participantId = "part-qa", seatSessionId = "seat-qa")

        val identity = roomSpeakerIdentity(turn, listOf(participant))
        assertEquals("Riffet QA", identity.label)
        assertEquals("claude", identity.backendId)
        assertEquals("qa", identity.memberId)
        assertEquals("claude-sonnet-4-6", identity.model)
        assertEquals("seat-qa", identity.seatSessionId)
        assertEquals(RoomParticipantRole.GUEST, identity.role)
    }
}
