package riffet.contracts

import kotlinx.serialization.Serializable

@Serializable
data class UndoGroupFile(
    val path: String,
    val before: String,
    val after: String,
    val expectedHash: String,
    val resultHash: String,
    val mode: String,
)

/** Files to review together before restoring any of them. */
@Serializable
data class UndoGroupPreview(
    val files: List<UndoGroupFile>,
    val fingerprint: String,
)

/** The submission fields used by the task delivery sheet, separate from the list summary. */
@Serializable
data class TaskSubmission(
    val id: String? = null,
    val summary: String,
    val snapshotState: String? = null,
    val evidence: TaskSubmissionEvidence,
)

@Serializable
data class TaskSubmissionEvidence(
    val fileGroups: List<TaskSubmissionGroup>? = null,
    val incomplete: Boolean? = null,
)

@Serializable
data class TaskSubmissionGroup(val projectId: String, val files: List<TaskSubmissionFile>)

@Serializable
data class TaskSubmissionFile(val path: String, val observed: Boolean? = null)
