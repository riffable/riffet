package riffet.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RoomContractTest {

    private val json = RiffetJson.instance

    @Test
    fun roomSnapshotDecodesFullAndMinimalPayloads() {
        val full = """
            {
              "participants": [
                {
                  "id": "p-1",
                  "roomSessionId": "s-room",
                  "seatSessionId": "s-seat-1",
                  "role": "guest",
                  "backendId": "codex",
                  "backendProfileId": "default",
                  "model": "gpt-5.4",
                  "memberId": "qa",
                  "label": "Riffet QA",
                  "createdAt": "2026-12-17T10:00:00Z",
                  "updatedAt": "2026-12-17T10:01:00Z"
                }
              ],
              "turns": [
                {
                  "id": "t-1",
                  "roomSessionId": "s-room",
                  "messageId": "m-1",
                  "participantId": "p-1",
                  "seatSessionId": "s-seat-1",
                  "seatRunId": "r-seat-1",
                  "backendId": "codex",
                  "model": "gpt-5.4",
                  "memberId": "qa",
                  "speakerLabel": "Riffet QA",
                  "userText": "@Riffet QA 审查一下",
                  "userPrompt": "审查一下",
                  "mentions": [{"backendId": "codex", "memberId": "qa", "label": "Riffet QA"}],
                  "afterMainRunId": "r-main-0",
                  "status": "completed",
                  "answerText": "已检查完成。",
                  "changedFiles": ["src/app.ts"],
                  "createdAt": "2026-12-17T10:00:05Z",
                  "completedAt": "2026-12-17T10:00:15Z"
                }
              ]
            }
        """.trimIndent()

        val decoded = json.decodeFromString(RoomSnapshot.serializer(), full)
        assertEquals(1, decoded.participants.size)
        assertEquals(RoomParticipantRole.GUEST, decoded.participants.first().role)
        assertEquals(1, decoded.turns.size)
        assertEquals(RoomTurnStatus.COMPLETED, decoded.turns.first().status)
        assertEquals(listOf("src/app.ts"), decoded.turns.first().changedFiles)

        val roundTripped = json.decodeFromString(
            RoomSnapshot.serializer(),
            json.encodeToString(RoomSnapshot.serializer(), decoded),
        )
        assertEquals(decoded, roundTripped)

        // Minimal / legacy payload with omitted optional fields and unknown future enum values.
        val minimal = """
            {
              "participants": [
                {
                  "id": "p-2",
                  "roomSessionId": "s-room",
                  "seatSessionId": "s-seat-2",
                  "role": "observer",
                  "backendId": "plugin-agent",
                  "label": "Plugin",
                  "futureField": 123
                }
              ],
              "turns": [
                {
                  "id": "t-2",
                  "roomSessionId": "s-room",
                  "messageId": "m-2",
                  "participantId": "p-2",
                  "seatSessionId": "s-seat-2",
                  "seatRunId": "r-seat-2",
                  "backendId": "plugin-agent",
                  "speakerLabel": "Plugin",
                  "userText": "@Plugin hi",
                  "userPrompt": "hi",
                  "status": "paused_future",
                  "createdAt": "2026-12-17T10:02:00Z"
                }
              ]
            }
        """.trimIndent()

        val legacyDecoded = json.decodeFromString(RoomSnapshot.serializer(), minimal)
        assertEquals(RoomParticipantRole.UNKNOWN, legacyDecoded.participants.first().role)
        assertNull(legacyDecoded.participants.first().model)
        assertEquals(RoomTurnStatus.UNKNOWN, legacyDecoded.turns.first().status)
        assertTrue(legacyDecoded.turns.first().mentions.isEmpty())
        assertNull(legacyDecoded.turns.first().answerText)
    }

    @Test
    fun roomStreamEventsRoundTripAndPreserveUnknownFrames() {
        val turn = RoomTurn(
            id = "t-1",
            roomSessionId = "s-room",
            messageId = "m-1",
            participantId = "p-1",
            seatSessionId = "s-seat-1",
            seatRunId = "r-1",
            backendId = "claude",
            speakerLabel = "Claude Code",
            userText = "@Claude Code review",
            userPrompt = "review",
            status = RoomTurnStatus.RUNNING,
            draftText = "Checking...",
            createdAt = "2026-12-17T10:00:00Z",
        )
        val encoded = json.encodeToString(RoomStreamEvent.serializer(), RoomStreamEvent.Turn(turn))
        assertTrue(encoded.contains(""""type":"turn""""))
        val decoded = json.decodeFromString(RoomStreamEvent.serializer(), encoded)
        assertEquals(RoomStreamEvent.Turn(turn), decoded)

        val future = json.decodeFromString(
            RoomStreamEvent.serializer(),
            """{"type":"reaction","turnId":"t-1","emoji":"thumbs_up"}""",
        )
        val unknown = assertIs<RoomStreamEvent.Unknown>(future)
        assertEquals("reaction", unknown.type)
    }

    @Test
    fun sessionOriginRoomKindDecodesBackwardsCompatibly() {
        val raw = """{"kind":"room","sessionId":"s-host"}"""
        val origin = json.decodeFromString(SessionOrigin.serializer(), raw)
        assertEquals("room", origin.kind)
        assertEquals("s-host", origin.sessionId)
    }

    @Test
    fun parseLeadingAgentMentionsMatchesContractRules() {
        val codex = AgentMention(backendId = "codex", label = "Codex")
        val claude = AgentMention(backendId = "claude", label = "Claude Code")
        val qa = AgentMention(backendId = "claude", memberId = "qa", label = "Riffet QA")

        val single = parseLeadingAgentMentions("@Codex 帮我看看这个方案有没有坑", listOf(codex))
        assertEquals(listOf(codex), single.leading)
        assertEquals(emptyList(), single.inline)
        assertEquals("帮我看看这个方案有没有坑", single.prompt)

        val multi = parseLeadingAgentMentions(
            "@Claude Code @Codex：各自评估下，必要时问下 @Riffet QA",
            listOf(claude, codex, qa),
        )
        assertEquals(listOf(claude, codex), multi.leading)
        assertEquals(listOf(qa), multi.inline)
        assertEquals("各自评估下，必要时问下 @Riffet QA", multi.prompt)

        val midSentence = parseLeadingAgentMentions("你先改代码，改完请 @Codex 审查一下", listOf(codex))
        assertEquals(emptyList(), midSentence.leading)
        assertEquals(listOf(codex), midSentence.inline)
        assertEquals("你先改代码，改完请 @Codex 审查一下", midSentence.prompt)

        val emptyPrompt = parseLeadingAgentMentions("@Codex   ", listOf(codex))
        assertEquals(emptyList(), emptyPrompt.leading)
        assertEquals(listOf(codex), emptyPrompt.inline)
        assertEquals("@Codex   ", emptyPrompt.prompt)

        val boundary = parseLeadingAgentMentions("@CodexPlus 帮我看看", listOf(codex))
        assertEquals(emptyList(), boundary.leading)
        assertEquals(listOf(codex), boundary.inline)
    }
}
