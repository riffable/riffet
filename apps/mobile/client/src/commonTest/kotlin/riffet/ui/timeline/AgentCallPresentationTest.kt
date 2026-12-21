package riffet.ui.timeline

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.AgentCall
import riffet.contracts.AgentCallTurn
import riffet.contracts.WorkbenchEvent
import riffet.core.ProjectedEvent
import riffet.core.TimelineItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class AgentCallPresentationTest {
    private fun toolItem(data: JsonObject): TimelineItem.Tool {
        val base = WorkbenchEvent(
            sequence = 10,
            sessionId = "caller-1",
            runId = "run-1",
            type = "tool_call",
            data = data,
            createdAt = "2026-12-18T00:00:00Z",
        )
        val projected = ProjectedEvent(base = base, projectionKey = "tool:10", sourceEvents = listOf(base), turn = "run:run-1")
        return TimelineItem.Tool(key = "tool:10", event = projected)
    }

    @Test
    fun longAgentWaitOutputSurvivesTruncation() {
        val prefix = """{"call":"callee-1","state":"completed","answer":"""
        val answer = "开头\n" + "带引号 \" 和反斜杠 \\ ".repeat(1800) + "结束"
        val quoted = JsonPrimitive(answer).toString()
        fun project(text: String): AgentCallRowProjection {
            val data = JsonObject(mapOf("toolName" to JsonPrimitive("agent_wait"), "rawOutput" to JsonPrimitive(text)))
            return assertNotNull(projectAgentCallRow(toolItem(data), emptyList(), stale = false))
        }
        // A complete value before a missing closing brace must not be shortened.
        assertEquals(answer, project(prefix + quoted).answerPreview)
        val partial = project(prefix + quoted.dropLast(1) + "\\")
        assertEquals("callee-1", partial.callId)
        assertEquals("开头", partial.title)
        assertEquals(answer.take(512).trimEnd(), partial.answerPreview)
        assertEquals("尾部", project(prefix + "\"尾部\\").answerPreview)
    }

    @Test
    fun `agentToolName and isAgentCallRow route agent_call and terminal agent_wait outside tool runs`() {
        val callData = JsonObject(
            mapOf(
                "toolName" to JsonPrimitive("mcp__riffet__agent_call"),
                "status" to JsonPrimitive("completed"),
                "rawInput" to JsonObject(mapOf("agent" to JsonPrimitive("codex"), "prompt" to JsonPrimitive("审查这段补丁\n重点看并发"))),
                "rawOutput" to JsonObject(
                    mapOf(
                        "structuredContent" to JsonObject(
                            mapOf(
                                "call" to JsonPrimitive("callee-1"),
                                "state" to JsonPrimitive("completed"),
                                "agent" to JsonPrimitive("codex"),
                                "model" to JsonPrimitive("gpt-5.4[effort=high]"),
                                "answer" to JsonPrimitive("整体没问题，建议加一把锁。"),
                            ),
                        ),
                    ),
                ),
            ),
        )
        assertEquals("agent_call", agentToolName(callData))
        assertTrue(isAgentCallRow(callData))
        val item = toolItem(callData)
        assertFalse(isToolRunItem(item))

        val projection = projectAgentCallRow(item, emptyList(), stale = false)
        assertNotNull(projection)
        assertEquals("call", projection.kind)
        assertEquals("callee-1", projection.callId)
        assertEquals("审查这段补丁", projection.title)
        assertEquals("codex", projection.backendId)
        assertEquals("gpt-5.4[effort=high]", projection.model)
        assertEquals("整体没问题，建议加一把锁。", projection.answerPreview)

        val pollingWait = JsonObject(
            mapOf(
                "toolName" to JsonPrimitive("mcp__riffet__agent_wait"),
                "rawInput" to JsonObject(mapOf("call" to JsonPrimitive("callee-1"))),
                "rawOutput" to JsonObject(mapOf("call" to JsonPrimitive("callee-1"), "state" to JsonPrimitive("working"))),
            ),
        )
        assertFalse(isAgentCallRow(pollingWait))

        val doneWait = JsonObject(
            mapOf(
                "toolName" to JsonPrimitive("mcp__riffet__agent_wait"),
                "rawInput" to JsonObject(mapOf("call" to JsonPrimitive("callee-1"))),
                "rawOutput" to JsonObject(
                    mapOf(
                        "call" to JsonPrimitive("callee-1"),
                        "state" to JsonPrimitive("completed"),
                        "answer" to JsonPrimitive("# 结论\n测试全绿"),
                    ),
                ),
            ),
        )
        assertTrue(isAgentCallRow(doneWait))
        val waitProjection = projectAgentCallRow(toolItem(doneWait), emptyList(), stale = false)
        assertNotNull(waitProjection)
        assertEquals("wait", waitProjection.kind)
        assertEquals("结论", waitProjection.title)
    }

    @Test
    fun `projectAgentCallRow resolves live call state and latest progress line by prompt fallback`() {
        val data = JsonObject(
            mapOf(
                "toolName" to JsonPrimitive("agent_call"),
                "status" to JsonPrimitive("in_progress"),
                "rawInput" to JsonObject(mapOf("agent" to JsonPrimitive("member/arch"), "prompt" to JsonPrimitive("帮我看下架构"))),
            ),
        )
        val liveCall = AgentCall(
            id = "callee-9",
            callerSessionId = "caller-1",
            backendId = "claude",
            memberId = "arch",
            memberName = "架构师",
            title = "帮我看下架构",
            state = "working",
            latest = "正在读取 WorkbenchView.swift",
            turns = listOf(AgentCallTurn("r1", "run-1", "帮我看下架构", "working", "2026-12-18T00:00:00Z")),
        )
        val projection = projectAgentCallRow(toolItem(data), listOf(liveCall), stale = false)
        assertNotNull(projection)
        assertEquals("callee-9", projection.callId)
        assertEquals("arch", projection.memberId)
        assertEquals("架构师", projection.memberName)
        assertEquals("working", projection.state)
        assertEquals("正在读取 WorkbenchView.swift", projection.latest)
    }

    @Test
    fun `agent call tool items are excluded from zero-gap compact packing`() {
        val callData = JsonObject(
            mapOf(
                "toolCallId" to JsonPrimitive("tc-compact"),
                "toolName" to JsonPrimitive("mcp__riffet__agent_call"),
                "status" to JsonPrimitive("in_progress"),
                "rawInput" to JsonObject(mapOf("agent" to JsonPrimitive("claude"), "prompt" to JsonPrimitive("check layout"))),
            ),
        )
        val readData = JsonObject(
            mapOf(
                "toolCallId" to JsonPrimitive("tc-read"),
                "toolName" to JsonPrimitive("Read"),
                "kind" to JsonPrimitive("read"),
                "status" to JsonPrimitive("completed"),
            ),
        )
        assertEquals(false, isCompactItem(toolItem(callData)))
        assertEquals(true, isCompactItem(toolItem(readData)))
    }
}
