package riffet.contracts

import kotlinx.serialization.Serializable

@Serializable
data class FileHistoryRevision(
    val id: String,
    val createdAt: String,
    val sequence: Long,
    val parentId: String? = null,
    val complete: Boolean,
)

@Serializable
data class FileHistoryPage(
    val revisions: List<FileHistoryRevision>,
    val nextCursor: String? = null,
    val interruptedUndo: InterruptedFileUndo? = null,
    val headId: String? = null,
)

@Serializable
data class InterruptedFileUndo(val checkpointId: String, val count: Long)

@Serializable
data class RevisionFile(
    val path: String,
    val status: String,
    val added: Long? = null,
    val removed: Long? = null,
    val binary: Boolean = false,
)

@Serializable
data class RevisionFilePage(
    val files: List<RevisionFile>,
    val total: Long,
    val nextCursor: String? = null,
    val complete: Boolean,
)

@Serializable
data class RevisionFileDiff(
    val path: String,
    val status: String,
    val before: String? = null,
    val after: String? = null,
    val complete: Boolean,
    val binary: Boolean = false,
    val parentId: String? = null,
    val gap: Boolean = false,
    val beforeRef: RevisionBlob? = null,
    val afterRef: RevisionBlob? = null,
    val hunks: List<RevisionHunk>? = null,
)

@Serializable
data class RevisionBlob(val mode: String)

@Serializable
data class RevisionHunk(val beforeStart: Int, val beforeEnd: Int, val afterStart: Int, val afterEnd: Int)

@Serializable
data class RevisionUndoPreview(
    val before: String,
    val after: String,
    val expectedHash: String,
    val resultHash: String,
    val mode: String? = null,
)

@Serializable
data class RevisionUndoResult(
    val recorded: Boolean? = null,
    val checkpointId: String? = null,
    val count: Long = 0,
)

@Serializable
data class RevisionUndoRecovery(val checkpointId: String, val skipped: List<String>)
