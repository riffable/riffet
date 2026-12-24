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
import riffet.contracts.RevisionUndoResult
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

private suspend fun RiffetApi.prepareGroupUndo(projectId: String, source: JsonObject): PreparedGroupUndo {
    val undoPath = resolvePath("/api/projects/${projectId.enc()}/changes/undo")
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
