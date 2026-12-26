package riffet.ui.timeline

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import riffet.contracts.NativeActivity
import riffet.contracts.NativeActivityStatus
import riffet.contracts.NativeDeliveryState
import riffet.contracts.NativeRunConfig
import riffet.contracts.NativeRunDetails
import riffet.contracts.NativeRunDiagnostic
import riffet.contracts.NativeRunInput
import riffet.contracts.Run
import riffet.contracts.RunState
import riffet.contracts.WorkbenchEvent
import riffet.core.AssistantPhase
import riffet.core.ProjectedEvent
import riffet.core.StatusTone
import riffet.core.TaskNotificationStatus
import riffet.core.TimelineItem
import kotlin.test.Test
import kotlin.test.assertEquals

class TimelineRowsTest {
    private val turn = "run:turn-1"
    private val at = "2026-11-22T05:39:00.000Z"

    private fun projected(sequence: Long, type: String, data: Map<String, String> = emptyMap()): ProjectedEvent {
        val base = WorkbenchEvent(
            sequence = sequence,
            sessionId = "session-1",
            runId = "turn-1",
            type = type,
            data = JsonObject(data.mapValues { JsonPrimitive(it.value) }),
            createdAt = at,
        )
        return ProjectedEvent(base = base, projectionKey = "event:$sequence", sourceEvents = listOf(base), turn = turn)
    }

    private fun user(sequence: Long, text: String) =
        TimelineItem.User(key = "user:$sequence", text = text, event = projected(sequence, "user_message_chunk"), attachments = emptyList())

    private fun assistant(sequence: Long, text: String) =
        TimelineItem.Assistant(key = "asst:$sequence", text = text, event = projected(sequence, "agent_message_chunk"))

    private fun tool(sequence: Long, kind: String, toolName: String) =
        TimelineItem.Tool(
            key = "tool:$sequence",
            event = projected(sequence, "tool_call", mapOf("toolCallId" to "call-$sequence", "kind" to kind, "toolName" to toolName, "status" to "completed")),
        )

    private fun describe(rows: List<TimelineRow>): List<String> = rows.map { row ->
        when (row) {
            is TimelineRow.Process -> "process(${row.items.joinToString(",") { it.key }})"
            is TimelineRow.Single -> "${row.item.key}:${row.footer.name}"
            is TimelineRow.Trigger -> "trigger"
        }
    }

    @Test
    fun appendingToolsThenReceivingAnInteractionMatchesFreshGrouping() {
        val first = listOf(user(1, "Check"), tool(2, "read", "Read"))
        var grouped = buildTimelineGrouping(first, true, "turn-1")
        val batch = first + listOf(tool(3, "read", "Read"), tool(4, "execute", "Run"))
        for (items in listOf(batch, batch + tool(5, "question", "AskQuestion"))) {
            grouped = updateTimelineGrouping(grouped, items, true, "turn-1")
            val fresh = buildTimelineGrouping(items, true, "turn-1")
            assertEquals(fresh.rows, grouped.rows)
            assertEquals(fresh.turnKeys, grouped.turnKeys)
            assertEquals(fresh.rowOfItem.toList(), grouped.rowOfItem.toList())
            assertEquals(fresh.lastIndexByTurn, grouped.lastIndexByTurn)
        }
    }

    @Test
    fun `streaming prose is ordinary but decision and failure details interrupt the hold`() {
        val call = tool(3, "execute", "Run")
        val question = tool(4, "question", "AskQuestion")
        fun failure(detail: String) = call.copy(
            event = projected(3, "tool_call", mapOf("kind" to "execute", "status" to "failed", "error" to detail)),
        )
        val refresh = TranscriptRefresh()
        val prompt = user(1, "Run it")
        refresh.update(listOf(prompt, assistant(2, "Starting"), call), transcriptRevision = 0)
        assertEquals(1L, refresh.criticalRevision)
        val output = assistant(2, "More output")
        refresh.update(listOf(prompt, output, call), transcriptRevision = 0)
        assertEquals(1L, refresh.criticalRevision)
        refresh.update(listOf(prompt, output, call, question), transcriptRevision = 0)
        assertEquals(2L, refresh.criticalRevision)
        refresh.update(listOf(prompt, output, failure("Failed to run"), question), transcriptRevision = 0)
        assertEquals(3L, refresh.criticalRevision)
        val updated = listOf(prompt, output, failure("Permission denied"), question)
        refresh.update(updated, transcriptRevision = 0)
        assertEquals(4L, refresh.criticalRevision)
        val interrupted = TimelineItem.Status("stop:5", StatusTone.MUTED, "Stopped", projected(5, "run_interrupted"))
        refresh.update(updated + interrupted, transcriptRevision = 0)
        assertEquals(5L, refresh.criticalRevision)
    }

    @Test
    fun `late delivery diagnostics and background failures are critical in a retained window`() {
        val refresh = TranscriptRefresh()
        val native = NativeRunDetails(
            input = NativeRunInput("Build", emptyList(), emptyList()), config = NativeRunConfig(mode = "default"),
            fingerprint = "build", standing = riffet.ui.state.standingOfStatus(riffet.contracts.RunStatus.SEND_FAILED), delivery = NativeDeliveryState.FAILED, attempt = 1, configRevision = 0,
        )
        val run = Run(
            id = "turn-1", sessionId = "session-1", commandId = "build", prompt = "Build",
            state = RunState.FAILED, native = native, createdAt = at, updatedAt = at,
        )
        val prompt = user(1, "Build").copy(run = run)
        refresh.update(listOf(prompt), transcriptRevision = 0)
        val failedRun = run.copy(error = "Command failed")
        refresh.update(listOf(prompt.copy(run = failedRun)), transcriptRevision = 0)
        assertEquals(2L, refresh.criticalRevision)
        val diagnostic = prompt.copy(run = failedRun.copy(native = native.copy(diagnostic = NativeRunDiagnostic("Check the command", at))))
        refresh.update(listOf(diagnostic), transcriptRevision = 0)
        assertEquals(3L, refresh.criticalRevision)

        val failed = TimelineItem.Activity("activity:2", NativeActivity("build", status = NativeActivityStatus.FAILED), projected(2, "activity"))
        refresh.update(listOf(diagnostic, failed), transcriptRevision = 0)
        assertEquals(4L, refresh.criticalRevision)
        val cancelled = TimelineItem.TaskNotification(
            key = "notification:3", taskKind = "shell", status = TaskNotificationStatus.CANCELLED,
            title = "Build", event = projected(3, "task_notification"),
        )
        val items = listOf(diagnostic, failed, cancelled)
        refresh.update(items, transcriptRevision = 0)
        assertEquals(5L, refresh.criticalRevision)
        refresh.update(items, transcriptRevision = 0, stopping = setOf("other"))
        assertEquals(6L, refresh.criticalRevision)
    }

    @Test
    fun `requested history prepends and return to latest advance the request version`() {
        val refresh = TranscriptRefresh()
        val latest = listOf(user(3, "Latest prompt"), assistant(4, "Reply"))
        refresh.update(latest, transcriptRevision = 0)
        val critical = refresh.criticalRevision
        val oldFailure = TimelineItem.Status("error:2", StatusTone.DANGER, "Failed", projected(2, "run_failed"))
        val history = listOf(user(1, "Earlier prompt"), oldFailure) + latest
        refresh.update(history, transcriptRevision = 1, hasNewerHistory = true)
        assertEquals(1L, refresh.requestedRevision)
        assertEquals(critical, refresh.criticalRevision)

        refresh.update(history + assistant(5, "Still streaming"), transcriptRevision = 1, hasNewerHistory = true)
        assertEquals(1L, refresh.requestedRevision)
        assertEquals(critical, refresh.criticalRevision)
        refresh.update(latest, transcriptRevision = 1, hasNewerHistory = false)
        assertEquals(2L, refresh.requestedRevision)
        assertEquals(critical, refresh.criticalRevision)
    }

    @Test
    fun `keeps unphased prose and AskQuestion outside process across skipped and answered continuations`() {
        val skipped = listOf(
            user(1, "Design tool calls"),
            assistant(2, "Reading code first."),
            tool(3, "read", "Read"),
            assistant(4, "Full design proposal."),
            tool(5, "question", "AskQuestion"),
            assistant(6, "Let me know your preference."),
        )
        assertEquals(
            listOf("user:1:NONE", "process(asst:2,tool:3)", "asst:4:NONE", "tool:5:NONE", "asst:6:SHOWN"),
            describe(buildTimelineRows(skipped, sessionRunning = false)),
        )

        val answered = listOf(
            user(1, "Review and fix"),
            tool(2, "read", "Read"),
            assistant(3, "Detailed analysis before asking."),
            tool(4, "question", "AskQuestion"),
            assistant(5, "Applying chosen option."),
            tool(6, "edit", "StrReplace"),
            assistant(7, "All edits completed."),
        )
        assertEquals(
            listOf("user:1:NONE", "process(tool:2)", "asst:3:NONE", "tool:4:NONE", "process(asst:5,tool:6)", "asst:7:SHOWN"),
            describe(buildTimelineRows(answered, sessionRunning = false)),
        )
    }

    @Test
    fun `keeps plan review tools outside process and carries footer when ending a turn`() {
        val items = listOf(
            user(1, "Make a plan"),
            tool(2, "read", "Read"),
            assistant(3, "Summary before plan review."),
            tool(4, "plan", "ExitPlanMode"),
        )
        val rows = buildTimelineRows(items, sessionRunning = false)
        assertEquals(
            listOf("user:1:NONE", "process(tool:2)", "asst:3:NONE", "tool:4:SHOWN"),
            describe(rows),
        )
        val planRow = rows.last() as TimelineRow.Single
        assertEquals("Summary before plan review.", planRow.answerText)
    }

    @Test
    fun `regroups when a tool updates its kind to an interaction tool`() {
        val before = listOf(
            user(1, "Ask me"),
            assistant(2, "Here is the context."),
            tool(3, "other", "AskQuestion"),
            assistant(4, "Closing."),
        )
        val grouping = buildTimelineGrouping(before, sessionRunning = false)
        assertEquals(listOf("user:1:NONE", "process(asst:2,tool:3)", "asst:4:SHOWN"), describe(grouping.rows))

        val after = listOf(
            before[0],
            before[1],
            tool(3, "question", "AskQuestion"),
            before[3],
        )
        val updated = updateTimelineGrouping(grouping, after, sessionRunning = false)
        assertEquals(listOf("user:1:NONE", "asst:2:NONE", "tool:3:NONE", "asst:4:SHOWN"), describe(updated.rows))
    }

    @Test
    fun `keeps pre-Ask process expanded while post-Ask work runs and folds both segments together once the turn completes`() {
        val items = listOf(
            user(1, "Coloring rules"),
            tool(2, "read", "Read"),
            assistant(3, "Which direction do you prefer?"),
            tool(4, "question", "AskQuestion"),
            TimelineItem.Tool(
                key = "tool:5",
                event = projected(5, "tool_call", mapOf("toolCallId" to "call-5", "kind" to "edit", "toolName" to "StrReplace", "status" to "in_progress")),
            ),
        )
        val rows = buildTimelineRows(items, sessionRunning = true)
        assertEquals(
            listOf("user:1:NONE", "process(tool:2)", "asst:3:NONE", "tool:4:NONE", "process(tool:5)"),
            describe(rows),
        )
        val beforeAsk = rows[1] as TimelineRow.Process
        val afterAsk = rows[4] as TimelineRow.Process
        assertEquals(false, beforeAsk.running)
        assertEquals(false, beforeAsk.turnActive)
        assertEquals(false, beforeAsk.canAutoFold)
        assertEquals(true, afterAsk.running)
        assertEquals(true, afterAsk.turnActive)
        assertEquals(false, afterAsk.canAutoFold)

        val finished = listOf(
            user(1, "Coloring rules"),
            tool(2, "read", "Read"),
            assistant(3, "Which direction do you prefer?"),
            tool(4, "question", "AskQuestion"),
            tool(5, "edit", "StrReplace"),
            assistant(6, "Updated the coloring rules."),
        )
        // Still streaming final answer: both segments stay expanded.
        val streaming = buildTimelineRows(finished, sessionRunning = true).filterIsInstance<TimelineRow.Process>()
        assertEquals(listOf(false, false), streaming.map { it.canAutoFold })

        // Once the whole turn settles: both segments fold together.
        val settled = buildTimelineRows(finished, sessionRunning = false).filterIsInstance<TimelineRow.Process>()
        assertEquals(listOf(true, true), settled.map { it.canAutoFold })
    }

    @Test
    fun `does not treat AskQuestion alone as an answer when the turn ends without final prose`() {
        val noFinalAnswer = listOf(
            user(1, "Connect TSP"),
            tool(2, "read", "Read"),
            tool(3, "question", "AskUserQuestion"),
            tool(4, "edit", "Edit"),
        )
        val processes = buildTimelineRows(noFinalAnswer, sessionRunning = false).filterIsInstance<TimelineRow.Process>()
        assertEquals(listOf(false, false), processes.map { it.canAutoFold })
    }

    @Test
    fun `moves held footer to trailing work after a mid-turn final_answer and keeps it when only a notification follows`() {
        val midAnswer = TimelineItem.Assistant(
            key = "asst:3",
            text = "Please push the wrapper branch.",
            event = projected(3, "agent_message_chunk"),
            phase = AssistantPhase.FINAL_ANSWER,
        )
        val liveTool = TimelineItem.Tool(
            key = "tool:4",
            event = projected(4, "tool_call", mapOf("toolCallId" to "call-4", "kind" to "execute", "toolName" to "Run", "status" to "in_progress")),
        )
        val running = buildTimelineGrouping(listOf(user(1, "Build and deploy"), tool(2, "execute", "Run"), midAnswer, liveTool), sessionRunning = true)
        assertEquals(listOf("user:1:NONE", "process(tool:2)", "asst:3:NONE", "process(tool:4)"), describe(running.rows))
        val trailing = running.rows[3] as TimelineRow.Process
        assertEquals(TurnFooter.HELD, trailing.footer)
        assertEquals(trailing.key, heldFooterRow(running.rows))

        // Incremental patch on the trailing tool keeps the same held footer.
        val patched = updateTimelineGrouping(
            running,
            listOf(user(1, "Build and deploy"), tool(2, "execute", "Run"), midAnswer, liveTool.copy(event = projected(4, "tool_call", mapOf("toolCallId" to "call-4", "kind" to "execute", "toolName" to "Run", "status" to "running")))),
            sessionRunning = true,
        )
        assertEquals(trailing.key, heldFooterRow(patched.rows))

        // Settling with a later final_answer moves the footer to the true final answer.
        val closingAnswer = TimelineItem.Assistant(
            key = "asst:5",
            text = "Package built.",
            event = projected(5, "agent_message_chunk"),
            phase = AssistantPhase.FINAL_ANSWER,
        )
        val settled = buildTimelineRows(listOf(user(1, "Build and deploy"), tool(2, "execute", "Run"), midAnswer, tool(4, "execute", "Run"), closingAnswer), sessionRunning = false)
        assertEquals(listOf("user:1:NONE", "process(tool:2)", "asst:3:NONE", "process(tool:4)", "asst:5:SHOWN"), describe(settled))

        // Only a same-turn task_notification after final_answer keeps the footer on that answer.
        val notice = TimelineItem.TaskNotification(key = "notice:4", taskKind = "shell", status = TaskNotificationStatus.COMPLETED, title = "build", event = projected(4, "task_notification"))
        val withNotice = buildTimelineRows(listOf(user(1, "Run in background"), midAnswer, notice), sessionRunning = false)
        assertEquals(TurnFooter.SHOWN, (withNotice[1] as TimelineRow.Single).footer)

        // If further work follows that same-turn notification, the mid-turn answer must not keep a duplicate footer.
        val resumedAfterNotice = buildTimelineRows(listOf(user(1, "Run in background"), midAnswer, notice, liveTool), sessionRunning = true)
        assertEquals(TurnFooter.NONE, (resumedAfterNotice[1] as TimelineRow.Single).footer)
        val trailingAfterNotice = resumedAfterNotice.last() as TimelineRow.Process
        assertEquals(TurnFooter.HELD, trailingAfterNotice.footer)
        assertEquals(trailingAfterNotice.key, heldFooterRow(resumedAfterNotice))
    }

    @Test
    fun `surfaces completed image_generation with an image outside Process without unfolding earlier commentary`() {
        fun imageTool(sequence: Long, status: String, withImage: Boolean): TimelineItem.Tool {
            val fields = buildMap {
                put("toolCallId", JsonPrimitive("call-$sequence"))
                put("kind", JsonPrimitive("image_generation"))
                put("toolName", JsonPrimitive("Generate image"))
                put("status", JsonPrimitive(status))
                if (withImage) {
                    put(
                        "content",
                        JsonArray(
                            listOf(
                                JsonObject(
                                    mapOf(
                                        "type" to JsonPrimitive("content"),
                                        "content" to JsonObject(
                                            mapOf(
                                                "type" to JsonPrimitive("image"),
                                                "path" to JsonPrimitive("/tmp/generated.png"),
                                            ),
                                        ),
                                    ),
                                ),
                            ),
                        ),
                    )
                }
            }
            val base = WorkbenchEvent(sequence = sequence, sessionId = "session-1", runId = "turn-1", type = "tool_call", data = JsonObject(fields), createdAt = at)
            return TimelineItem.Tool(key = "tool:$sequence", event = ProjectedEvent(base = base, projectionKey = "event:$sequence", sourceEvents = listOf(base), turn = turn))
        }

        val running = buildTimelineGrouping(listOf(user(1, "Draw"), assistant(2, "Planning..."), imageTool(3, "in_progress", false)), sessionRunning = true)
        assertEquals(listOf("user:1:NONE", "process(asst:2,tool:3)"), describe(running.rows))

        // Incremental update transitioning from running to completed with an image must regroup out of Process.
        val surfaced = updateTimelineGrouping(
            running,
            listOf(user(1, "Draw"), assistant(2, "Planning..."), imageTool(3, "completed", true)),
            sessionRunning = false,
        )
        assertEquals(listOf("user:1:NONE", "process(asst:2)", "tool:3:SHOWN"), describe(surfaced.rows))
        assertEquals(true, (surfaced.rows[1] as TimelineRow.Process).canAutoFold)

        val withAnswer = buildTimelineRows(
            listOf(user(1, "Draw"), assistant(2, "Planning..."), imageTool(3, "completed", true), assistant(4, "Here is your meme.")),
            sessionRunning = false,
        )
        assertEquals(listOf("user:1:NONE", "process(asst:2)", "tool:3:NONE", "asst:4:SHOWN"), describe(withAnswer))
        assertEquals(true, (withAnswer[1] as TimelineRow.Process).canAutoFold)
    }

    @Test
    fun `split turn keeps stable process key across older history prepends and multi-segment separators`() {
        // Initially only the tail of turn-1 is inside the resident window (tools 4..5 + answer 6).
        val tailOnly = buildTimelineRows(
            listOf(tool(4, "read", "Read"), tool(5, "edit", "Edit"), assistant(6, "Done")),
            sessionRunning = false,
        )
        val tailProcess = tailOnly.filterIsInstance<TimelineRow.Process>().single()
        assertEquals("turn-process:$turn", tailProcess.key)

        // Prepending older tools 2..3 into the same split turn must keep the exact same Process key.
        val prepended = buildTimelineRows(
            listOf(tool(2, "search", "Grep"), tool(3, "read", "Read"), tool(4, "read", "Read"), tool(5, "edit", "Edit"), assistant(6, "Done")),
            sessionRunning = false,
        )
        assertEquals(tailProcess.key, prepended.filterIsInstance<TimelineRow.Process>().single().key)

        // Prepending the opening prompt 1 must still keep the exact same Process key.
        val fullTurn = buildTimelineRows(
            listOf(user(1, "Fix it"), tool(2, "search", "Grep"), tool(3, "read", "Read"), tool(4, "read", "Read"), tool(5, "edit", "Edit"), assistant(6, "Done")),
            sessionRunning = false,
        )
        assertEquals(tailProcess.key, fullTurn.filterIsInstance<TimelineRow.Process>().single().key)

        // A turn split by a standalone interaction tool keeps distinct, stable keys for both segments.
        val afterQuestionOnly = buildTimelineRows(
            listOf(tool(3, "question", "AskQuestion"), tool(4, "edit", "Edit"), assistant(5, "Applied")),
            sessionRunning = false,
        )
        val secondSegmentKey = afterQuestionOnly.filterIsInstance<TimelineRow.Process>().single().key
        assertEquals("turn-process:$turn:after:tool:3", secondSegmentKey)

        val bothSegments = buildTimelineRows(
            listOf(user(1, "Fix it"), tool(2, "read", "Read"), tool(3, "question", "AskQuestion"), tool(4, "edit", "Edit"), assistant(5, "Applied")),
            sessionRunning = false,
        )
        val processes = bothSegments.filterIsInstance<TimelineRow.Process>()
        assertEquals(listOf("turn-process:$turn", secondSegmentKey), processes.map { it.key })
    }
}
