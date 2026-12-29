package riffet.contracts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class WorkflowContractTest {
    private val json = RiffetJson.instance

    @Test
    fun worktreeListingKeepsCurrentAndPreviousDeliveries() {
        val version = """
            {"createdAt":"2026-12-19T10:00:00Z","base":"base","branch":"workflow",
             "head":"head","indexTree":"index-tree","indexHash":"index-hash","tree":"tree",
             "pending":true,"files":2,"complete":true}
        """.trimIndent()
        val current = version.replaceFirst("{", """{"versionId":"current",""")
        val previous = version.replaceFirst("{", """{"versionId":"previous",""")
        val response = json.decodeFromString<WorkflowWorktreesResponse>(
            """
            {"worktrees":[
              {"attemptId":"attempt","stepId":"step","worktreeProjectId":"child","worktreeBase":"base",
               "active":true,"archived":false,"delivery":$current,"deliveries":[$previous]},
              {"attemptId":"new","stepId":"step","worktreeProjectId":"other"}
            ]}
            """.trimIndent(),
        )
        val (saved, unsaved) = response.worktrees
        assertEquals("current", saved.delivery?.versionId)
        assertTrue(saved.delivery?.pending == true)
        assertEquals(listOf("previous"), saved.deliveries?.map { it.versionId })
        assertNull(unsaved.delivery)

        val session = json.decodeFromString<SessionWorkflowsResponse>(
            """
            {"runs":[{"id":"run","attempts":[
              {"id":"author","stepId":"write","delivery":$current,"deliveries":[$previous]},
              {"id":"reader","stepId":"review","reviewedVersionIds":["previous"],
               "inputDeliveries":[{"attemptId":"author","workspaceId":"child","sessionId":"s","delivery":$previous}]}
            ]}]}
            """.trimIndent(),
        )
        val (author, reader) = session.runs.single().attempts
        assertEquals(saved.delivery, author.delivery)
        assertEquals(author.deliveries?.single(), reader.inputDeliveries?.single()?.delivery)
        assertEquals(listOf("previous"), reader.reviewedVersionIds)
        val files = json.decodeFromString<WorkflowDeliveryList>(
            """
            {"delivery":$current,"files":[],"total":0,
             "commands":[{"command":"test","result":"failed","exitCode":2,"sessionId":"s","at":"now"}]}
            """.trimIndent(),
        )
        assertEquals(2, files.commands?.single()?.exitCode)
    }

    @Test
    fun workflowRunRoundTripsWithWhenKeywordAndLenientEnums() {
        val raw = """
            {
              "id": "run-1",
              "requestId": "req-1",
              "projectId": "proj-1",
              "sessionId": "sess-1",
              "input": "Ship feature X",
              "status": "waiting",
              "createdAt": "2026-12-19T10:00:00Z",
              "updatedAt": "2026-12-19T10:05:00Z",
              "plan": {
                "name": "Review Pipeline",
                "parallel": 2,
                "steps": [
                  {
                    "id": "plan",
                    "title": "Plan",
                    "agent": "claude",
                    "prompt": "Draft plan"
                  },
                  {
                    "id": "gate",
                    "title": "Owner Gate",
                    "prompt": "Approve?",
                    "dependsOn": ["plan"],
                    "when": { "stepId": "plan", "verdict": "pass" }
                  }
                ]
              },
              "attempts": [
                {
                  "id": "att-1",
                  "stepId": "plan",
                  "sessionId": "sess-plan",
                  "commandId": "cmd-1",
                  "agent": "claude",
                  "status": "completed",
                  "verdict": "pass",
                  "createdAt": "2026-12-19T10:00:01Z"
                },
                {
                  "id": "att-2",
                  "stepId": "gate",
                  "sessionId": "sess-1",
                  "commandId": "cmd-2",
                  "status": "waiting",
                  "createdAt": "2026-12-19T10:02:00Z"
                }
              ]
            }
        """.trimIndent()

        val decoded = json.decodeFromString(WorkflowRun.serializer(), raw)
        assertEquals(WorkflowStatus.WAITING, decoded.status)
        assertEquals("plan", decoded.plan.steps[1].whenCondition?.stepId)
        assertEquals(WorkflowVerdict.PASS, decoded.plan.steps[1].whenCondition?.verdict)
        assertTrue(decoded.plan.steps[1].isOwnerDecision)
        assertEquals(1, decoded.waitingHumanSteps.size)
        assertEquals("gate", decoded.waitingHumanSteps.first().first.id)

        val encoded = json.encodeToString(WorkflowRun.serializer(), decoded)
        assertTrue(encoded.contains(""""when":{"stepId":"plan","verdict":"pass"}"""))
        val roundTripped = json.decodeFromString(WorkflowRun.serializer(), encoded)
        assertEquals(decoded, roundTripped)

        // Future unknown enum values decode leniently.
        val futureRaw = """
            {
              "id": "run-2",
              "status": "archived_future",
              "plan": {
                "name": "Future",
                "steps": [{ "id": "s1", "title": "S1", "when": { "stepId": "s0", "verdict": "maybe" } }]
              },
              "attempts": [{ "id": "a1", "stepId": "s1", "status": "queued_future" }]
            }
        """.trimIndent()
        val future = json.decodeFromString(WorkflowRun.serializer(), futureRaw)
        assertEquals(WorkflowStatus.UNKNOWN, future.status)
        assertEquals(WorkflowVerdict.UNKNOWN, future.plan.steps.first().whenCondition?.verdict)
        assertEquals(WorkflowAttemptStatus.UNKNOWN, future.attempts.first().status)
        assertNull(future.latestAttempt("missing"))
    }

    @Test
    fun workflowActionsSerializeAndDeserializeWithKindDiscriminator() {
        val actions: List<WorkflowAction> = listOf(
            WorkflowAction.Pause,
            WorkflowAction.Resume,
            WorkflowAction.Cancel,
            WorkflowAction.Stop(stepId = "s1", attemptId = "a1"),
            WorkflowAction.Retry(stepId = "s1", attemptId = "a1", agent = "codex", model = "gpt-5.4"),
            WorkflowAction.Decide(stepId = "gate", attemptId = "a2", verdict = WorkflowVerdict.PASS, output = "LGTM"),
            WorkflowAction.Fork(stepId = "s2", requestId = "fork-1"),
        )
        for (action in actions) {
            val encoded = json.encodeToString(WorkflowAction.serializer(), action)
            val decoded = json.decodeFromString(WorkflowAction.serializer(), encoded)
            assertEquals(action, decoded)
        }
        val unknown = json.decodeFromString(
            WorkflowAction.serializer(),
            """{"kind":"teleport","stepId":"s1"}""",
        )
        assertIs<WorkflowAction.Unknown>(unknown)
        assertEquals("teleport", unknown.kind)
    }

    @Test
    fun workflowStagesGroupsDiamondDagAndGuardsCycles() {
        val diamond = WorkflowPlan(
            name = "Diamond",
            steps = listOf(
                WorkflowStep(id = "spec", title = "Spec", agent = "claude"),
                WorkflowStep(id = "implA", title = "Impl A", agent = "codex", dependsOn = listOf("spec")),
                WorkflowStep(id = "implB", title = "Impl B", agent = "cursor", dependsOn = listOf("spec")),
                WorkflowStep(
                    id = "verify",
                    title = "Verify",
                    dependsOn = listOf("implA"),
                    whenCondition = WorkflowWhen(stepId = "implB", verdict = WorkflowVerdict.PASS),
                ),
            ),
        )
        val stages = workflowStages(diamond)
        assertEquals(
            listOf(listOf("spec"), listOf("implA", "implB"), listOf("verify")),
            stages.map { stage -> stage.map { it.id } },
        )

        val cyclic = WorkflowPlan(
            name = "Cycle",
            steps = listOf(
                WorkflowStep(id = "a", title = "A", dependsOn = listOf("b")),
                WorkflowStep(id = "b", title = "B", dependsOn = listOf("a")),
            ),
        )
        val cycleStages = workflowStages(cyclic)
        assertEquals(1, cycleStages.size)
        assertEquals(listOf("a", "b"), cycleStages.first().map { it.id })
    }
}
