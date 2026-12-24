package riffet.shared

import io.ktor.http.HttpMethod
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import riffet.contracts.FileHistoryPage
import riffet.contracts.Project
import riffet.contracts.RevisionFileDiff
import riffet.contracts.RevisionFilePage
import riffet.contracts.RevisionUndoPreview
import riffet.contracts.RevisionUndoRecovery
import riffet.contracts.RevisionUndoResult
import kotlin.uuid.Uuid

private fun changesPath(projectId: String): String = "/api/projects/${projectId.enc()}/changes"
private fun revisionPath(projectId: String, revisionId: String): String = "${changesPath(projectId)}/${revisionId.enc()}"

@Throws(Exception::class)
suspend fun RiffetApi.fileHistory(projectId: String, cursor: String? = null): FileHistoryPage =
    fileHistory(projectId, cursor, null)

@Throws(Exception::class)
suspend fun RiffetApi.fileHistory(projectId: String, cursor: String?, path: String?): FileHistoryPage =
    get(changesPath(projectId), listOfNotNull(cursor?.let { "cursor" to it }, path?.let { "path" to it })).decode()

@Throws(Exception::class)
suspend fun RiffetApi.createHistoryProject(projectId: String, revisionId: String, requestId: String): Project =
    post("${revisionPath(projectId, revisionId)}/project", buildJsonObject {
        put("requestId", requestId)
    }).decode()

@Throws(Exception::class)
suspend fun RiffetApi.recoverRevisionUndo(projectId: String, checkpointId: String): RevisionUndoRecovery =
    post("${changesPath(projectId)}/recover", buildJsonObject { put("checkpointId", checkpointId) }).decode()

@Throws(Exception::class)
suspend fun RiffetApi.revisionFiles(projectId: String, revisionId: String, baseId: String? = null, cursor: String? = null): RevisionFilePage =
    get(
        "${revisionPath(projectId, revisionId)}/diff",
        listOfNotNull(baseId?.let { "baseId" to it }, cursor?.let { "cursor" to it }),
    ).decode()

@Throws(Exception::class)
suspend fun RiffetApi.revisionFileDiff(projectId: String, revisionId: String, baseId: String?, path: String): RevisionFileDiff =
    get(
        "${revisionPath(projectId, revisionId)}/diff",
        listOfNotNull(baseId?.let { "baseId" to it }, "path" to path),
    ).decode()

@Throws(Exception::class)
suspend fun RiffetApi.previewRevisionUndo(projectId: String, revisionId: String, path: String, currentId: String): RevisionUndoPreview =
    post("${revisionPath(projectId, revisionId)}/undo", undoBody(path, currentId)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.previewRevisionUndo(
    projectId: String, revisionId: String, path: String, currentId: String, hunk: Int,
): RevisionUndoPreview =
    post("${revisionPath(projectId, revisionId)}/undo", undoBody(path, currentId, hunk = hunk)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.applyRevisionUndo(
    projectId: String, revisionId: String, path: String, currentId: String, preview: RevisionUndoPreview, requestId: String,
): RevisionUndoResult =
    post("${revisionPath(projectId, revisionId)}/undo", undoBody(path, currentId, preview, requestId)).decode()

@Throws(Exception::class)
suspend fun RiffetApi.applyRevisionUndo(
    projectId: String, revisionId: String, path: String, currentId: String, preview: RevisionUndoPreview, requestId: String, hunk: Int,
): RevisionUndoResult =
    post("${revisionPath(projectId, revisionId)}/undo", undoBody(path, currentId, preview, requestId, hunk)).decode()

private fun undoBody(
    path: String, currentId: String, preview: RevisionUndoPreview? = null, requestId: String? = null, hunk: Int? = null,
) =
    buildJsonObject {
        put("path", path)
        put("currentId", currentId)
        hunk?.let { put("hunk", it) }
        if (preview == null) {
            put("preview", true)
        } else {
            put("expectedHash", preview.expectedHash)
            put("resultHash", preview.resultHash)
            put("requestId", requireNotNull(requestId))
        }
    }

/** Resolve the project once so a routing change cannot move a displayed edit or its undo to another server. */
@Throws(Exception::class)
suspend fun RiffetApi.inspectRevisionFile(projectId: String, revisionId: String, baseId: String?, path: String): RevisionFileInspection {
    val historyPath = resolvePath(changesPath(projectId))
    val versionPath = "$historyPath/${revisionId.enc()}"
    val query = listOfNotNull(baseId?.let { "baseId" to it }, "path" to path)
    val diff = requestResolved(HttpMethod.Get, "$versionPath/diff", query).decode<RevisionFileDiff>()
    return RevisionFileInspection(this, historyPath, "$versionPath/undo", path, baseId, diff)
}

class RevisionFileInspection internal constructor(
    private val api: RiffetApi,
    private val historyPath: String,
    private val undoPath: String,
    val path: String,
    private val baseId: String?,
    val diff: RevisionFileDiff,
) {
    val canPreviewUndo: Boolean get() {
        val mode = diff.afterRef?.mode
        return baseId == null && diff.path == path && diff.parentId != null && diff.complete && !diff.gap &&
            !diff.binary && diff.status == "modified" && diff.before != null && diff.after != null &&
            diff.beforeRef?.mode == mode && (mode == "100644" || mode == "100755")
    }

    @Throws(Exception::class)
    suspend fun prepareUndo(): PreparedRevisionUndo = with(api) {
        check(canPreviewUndo)
        val history = requestResolved(HttpMethod.Get, historyPath).decode<FileHistoryPage>()
        if (history.interruptedUndo != null) {
            throw RiffetHttpException(409, "UNDO_RECOVERY_REQUIRED", "An interrupted undo needs review")
        }
        val currentId = history.headId ?: history.revisions.firstOrNull()?.id
            ?: throw RiffetHttpException(409, "UNDO_INCOMPLETE", "No current saved version")
        val preview = requestResolved(HttpMethod.Post, undoPath, body = undoBody(path, currentId)).decode<RevisionUndoPreview>()
        if (preview.mode != diff.afterRef?.mode) {
            throw RiffetHttpException(409, "FILE_CHANGED", "The file mode changed")
        }
        PreparedRevisionUndo(api, undoPath, path, currentId, preview)
    }
}

class PreparedRevisionUndo internal constructor(
    private val api: RiffetApi,
    private val undoPath: String,
    private val path: String,
    private val currentId: String,
    val preview: RevisionUndoPreview,
) {
    private val requestId = Uuid.random().toString()
    private val confirmLock = Mutex()
    private var sent = false

    /** A missing receipt means the result is unknown. This preview can send its confirmation only once. */
    @Throws(Exception::class)
    suspend fun confirm(): RevisionUndoResult? = confirmLock.withLock {
        check(!sent)
        sent = true
        try {
            val result = with(api) {
                requestResolved(HttpMethod.Post, undoPath, body = undoBody(path, currentId, preview, requestId))
                    .decode<RevisionUndoResult>()
            }
            result.takeIf { it.count == 1L && !it.checkpointId.isNullOrEmpty() }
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
