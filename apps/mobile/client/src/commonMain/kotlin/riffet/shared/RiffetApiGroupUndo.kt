package riffet.shared

import io.ktor.http.HttpMethod
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.CHANGES_BUDGET_UNDO_FILES
import riffet.contracts.RevisionUndoResult
import riffet.contracts.TaskSubmission
import riffet.contracts.TaskSubmissionGroup
import riffet.contracts.SessionOutputScope
import riffet.contracts.TimelineRow
import riffet.contracts.UndoGroupPreview
import riffet.core.SessionOutput
import riffet.core.sessionOutputOf
import kotlin.uuid.Uuid

data class ScopedSessionOutputs(val items: List<SessionOutput>, val total: Long)

@Serializable
private data class ScopedOutputsBody(
    val items: List<TimelineRow.FileChange>,
    val total: Long,
    val scope: SessionOutputScope? = null,
)

/** The server echoes the selected scope. Older servers may return the whole session instead. */
@Throws(Exception::class)
suspend fun RiffetApi.sessionOutputsForTurn(id: String, lane: String, turn: String): ScopedSessionOutputs? {
    val response = get("/api/v3/sessions/${id.enc()}/outputs", listOf("lane" to lane, "turn" to turn))
        .decode<ScopedOutputsBody>()
    if (response.scope != SessionOutputScope(lane, turn)) return null
    return ScopedSessionOutputs(response.items.map(::sessionOutputOf), response.total)
}

@Throws(Exception::class)
suspend fun RiffetApi.prepareTurnUndo(projectId: String, sessionId: String, lane: String, turn: String): PreparedGroupUndo =
    prepareGroupUndo(projectId, buildJsonObject {
        put("kind", "turn")
        put("sessionId", sessionId)
        put("lane", lane)
        put("turn", turn)
    })

@Throws(Exception::class)
suspend fun RiffetApi.prepareSelectedUndo(
    projectId: String, revisionId: String, currentId: String, paths: List<String>,
): PreparedGroupUndo {
    require(paths.isNotEmpty() && paths.distinct().size == paths.size)
    val prepared = prepareGroupUndo(projectId, buildJsonObject {
        put("kind", "revision")
        put("revisionId", revisionId)
        put("currentId", currentId)
        put("paths", JsonArray(paths.map { JsonPrimitive(it) }))
    })
    // An older server may ignore the selection and return the entire revision.
    val returned = prepared.preview.files.map { it.path }
    if (returned.size != paths.size || returned.toSet() != paths.toSet()) {
        throw RiffetHttpException(409, "UNDO_INCOMPLETE", "The preview does not match the selected files")
    }
    return prepared
}

@Serializable
private data class TaskDeliveries(val items: List<Delivery>) {
    @Serializable
    data class Delivery(val id: String, val submission: TaskSubmission? = null)
}

/** The task list is the only route carrying submissions. Fetch it when the delivery is opened. */
@Throws(Exception::class)
suspend fun RiffetApi.taskSubmission(workItemId: String): TaskSubmission? =
    get("/api/work-items").decode<TaskDeliveries>().items.singleOrNull { it.id == workItemId }?.submission

fun TaskSubmission.canUndo(group: TaskSubmissionGroup): Boolean =
    !id.isNullOrBlank() && snapshotState == "complete" && evidence.incomplete != true &&
        evidence.fileGroups?.singleOrNull { it.projectId == group.projectId } == group &&
        group.files.size in 1..CHANGES_BUDGET_UNDO_FILES && group.files.none { it.observed == true }

@Throws(Exception::class)
suspend fun RiffetApi.prepareSubmissionUndo(
    workItemId: String, submission: TaskSubmission, group: TaskSubmissionGroup,
): PreparedGroupUndo {
    require(submission.canUndo(group))
    // The group was read from this task's server. A local read must never be redirected by the locator.
    val path = resolveServerPath("/api/projects/${group.projectId.enc()}/changes/undo", targetServerId = targetServerId)
    val source = buildJsonObject {
        put("kind", "submission")
        put("workItemId", workItemId)
        put("submissionId", submission.id)
    }
    val prepared = requestGroupPreview(path, source)
    val expected = group.files.map { it.path }
    val returned = prepared.preview.files.map { it.path }
    if (prepared.preview.fingerprint.isBlank() || returned.size != expected.size || returned.toSet() != expected.toSet() ||
        returned.distinct().size != returned.size
    ) throw RiffetHttpException(409, "UNDO_INCOMPLETE", "The preview does not match the submitted files")
    return prepared
}

private suspend fun RiffetApi.prepareGroupUndo(projectId: String, source: JsonObject): PreparedGroupUndo =
    requestGroupPreview(resolvePath("/api/projects/${projectId.enc()}/changes/undo"), source)

private suspend fun RiffetApi.requestGroupPreview(undoPath: String, source: JsonObject): PreparedGroupUndo {
    val body = buildJsonObject {
        put("source", source)
        put("preview", true)
    }
    val preview = requestResolved(HttpMethod.Post, undoPath, body = body).decode<UndoGroupPreview>()
    return PreparedGroupUndo(this, undoPath, source, preview)
}

class PreparedGroupUndo internal constructor(
    private val api: RiffetApi,
    private val undoPath: String,
    private val source: JsonObject,
    val preview: UndoGroupPreview,
) {
    private val requestId = Uuid.random().toString()
    private val confirmLock = Mutex()
    private var sent = false

    /** Confirms on the preview's server only once. A missing receipt means the result is unknown. */
    @Throws(Exception::class)
    suspend fun confirm(): RevisionUndoResult? = confirmLock.withLock {
        check(!sent)
        sent = true
        val body = buildJsonObject {
            put("source", source)
            put("fingerprint", preview.fingerprint)
            put("requestId", requestId)
        }
        try {
            val result = with(api) {
                requestResolved(HttpMethod.Post, undoPath, body = body).decode<RevisionUndoResult>()
            }
            result.takeIf { it.count == preview.files.size.toLong() && !it.checkpointId.isNullOrEmpty() }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: RiffetUnauthenticatedException) {
            throw error
        } catch (error: RiffetHttpException) {
            if (error.status < 500) throw error
            null
        } catch (_: Exception) {
            null
        }
    }
}
