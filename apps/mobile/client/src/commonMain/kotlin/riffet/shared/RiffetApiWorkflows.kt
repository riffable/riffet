package riffet.shared

import kotlinx.serialization.Serializable
import riffet.contracts.GitDeliveryPreview
import riffet.contracts.GitDeliveryPreviewFileRequest
import riffet.contracts.ProjectWorkflowsResponse
import riffet.contracts.SessionWorkflowsResponse
import riffet.contracts.WorkflowAction
import riffet.contracts.WorkflowDeliveryDiff
import riffet.contracts.WorkflowDeliveryList
import riffet.contracts.WorkflowLibraryResponse
import riffet.contracts.WorkflowMessage
import riffet.contracts.WorkflowMessageSendRequest
import riffet.contracts.WorkflowRun
import riffet.contracts.WorkflowRunDetailResponse
import riffet.contracts.WorkflowStart
import riffet.contracts.WorkflowWorktreeCleanupResult
import riffet.contracts.WorkflowWorktreeEntry
import riffet.contracts.WorkflowWorktreesResponse

/*
 * Workflow REST endpoints (`apps/server/src/routes/workflows.ts`).
 */

/** `GET /api/workflows`: global workflow definitions and run summaries across visible projects. */
@Throws(Exception::class)
suspend fun RiffetApi.workflowsLibrary(): WorkflowLibraryResponse =
    get("/api/workflows").decode()

/** `GET /api/sessions/:id/workflows`: draft and runs linked to [sessionId]. */
@Throws(Exception::class)
suspend fun RiffetApi.sessionWorkflows(sessionId: String): SessionWorkflowsResponse =
    get("/api/sessions/${sessionId.enc()}/workflows").decode()

/** `GET /api/projects/:id/workflows` (optionally `?plans=1` for definitions only). */
@Throws(Exception::class)
suspend fun RiffetApi.projectWorkflows(projectId: String, plansOnly: Boolean = false): ProjectWorkflowsResponse =
    get(
        "/api/projects/${projectId.enc()}/workflows",
        if (plansOnly) listOf("plans" to "1") else emptyList(),
    ).decode()

/** `POST /api/projects/:id/workflows/runs`: starts a new workflow run. */
@Throws(Exception::class)
suspend fun RiffetApi.startWorkflow(projectId: String, request: WorkflowStart): WorkflowRun =
    post("/api/projects/${projectId.enc()}/workflows/runs", wireBody(request)).decode()

/** `GET /api/projects/:id/workflows/runs/:runId`: full run detail and inter-step messages. */
@Throws(Exception::class)
suspend fun RiffetApi.workflowRun(projectId: String, runId: String): WorkflowRunDetailResponse =
    get("/api/projects/${projectId.enc()}/workflows/runs/${runId.enc()}").decode()

/** `POST /api/projects/:id/workflows/runs/:runId/actions`: executes pause/resume/cancel/stop/retry/decide/append/fork. */
@Throws(Exception::class)
suspend fun RiffetApi.workflowAction(projectId: String, runId: String, action: WorkflowAction): WorkflowRun =
    post("/api/projects/${projectId.enc()}/workflows/runs/${runId.enc()}/actions", wireBody(action)).decode()

/** `POST /api/projects/:id/workflows/runs/:runId/messages`: posts a message into a workflow run board. */
@Throws(Exception::class)
suspend fun RiffetApi.sendWorkflowMessage(
    projectId: String,
    runId: String,
    text: String,
    to: String? = null,
): WorkflowMessage =
    post(
        "/api/projects/${projectId.enc()}/workflows/runs/${runId.enc()}/messages",
        wireBody(WorkflowMessageSendRequest(text = text, to = to)),
    ).decode()

/** `GET /api/projects/:id/workflows/runs/:runId/worktrees`: inspects git worktrees attached to attempts. */
@Throws(Exception::class)
suspend fun RiffetApi.workflowWorktrees(projectId: String, runId: String): List<WorkflowWorktreeEntry> =
    get("/api/projects/${projectId.enc()}/workflows/runs/${runId.enc()}/worktrees")
        .decode<WorkflowWorktreesResponse>().worktrees

private fun workflowDeliveryPath(projectId: String, runId: String, attemptId: String, versionId: String): String =
    "/api/projects/${projectId.enc()}/workflows/runs/${runId.enc()}/worktrees/${attemptId.enc()}/deliveries/${versionId.enc()}"

@Throws(Exception::class)
suspend fun RiffetApi.workflowDelivery(
    projectId: String, runId: String, attemptId: String, versionId: String, offset: Int = 0, baseVersionId: String? = null,
): WorkflowDeliveryList =
    get(
        workflowDeliveryPath(projectId, runId, attemptId, versionId),
        listOfNotNull("offset" to offset.toString(), baseVersionId?.let { "baseVersionId" to it }),
    ).decode()

@Throws(Exception::class)
suspend fun RiffetApi.workflowDeliveryDiff(
    projectId: String, runId: String, attemptId: String, versionId: String, path: String, baseVersionId: String? = null,
): WorkflowDeliveryDiff =
    get(
        workflowDeliveryPath(projectId, runId, attemptId, versionId) + "/diff",
        listOfNotNull("path" to path, baseVersionId?.let { "baseVersionId" to it }),
    ).decode()

@Serializable
private data class MergePreviewRequest(
    val strategy: String,
    val commitPending: Boolean,
    val file: GitDeliveryPreviewFileRequest? = null,
)

/** Computes a preview for the current delivery without applying it. */
@Throws(Exception::class)
suspend fun RiffetApi.workflowMergePreview(
    projectId: String, runId: String, attemptId: String, versionId: String, strategy: String,
    commitPending: Boolean, file: GitDeliveryPreviewFileRequest? = null,
): GitDeliveryPreview =
    post(
        workflowDeliveryPath(projectId, runId, attemptId, versionId) + "/merge-preview",
        wireBody(MergePreviewRequest(strategy, commitPending, file)),
    ).decode()

/** `POST /api/projects/:id/workflows/runs/:runId/worktrees/cleanup`: removes inactive shadow worktrees. */
@Throws(Exception::class)
suspend fun RiffetApi.cleanupWorkflowWorktrees(projectId: String, runId: String): WorkflowWorktreeCleanupResult =
    post("/api/projects/${projectId.enc()}/workflows/runs/${runId.enc()}/worktrees/cleanup").decode()
