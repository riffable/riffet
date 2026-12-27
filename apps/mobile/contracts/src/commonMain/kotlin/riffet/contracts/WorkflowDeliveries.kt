package riffet.contracts

import kotlinx.serialization.Serializable

@Serializable
data class WorkflowDelivery(
    val versionId: String,
    val createdAt: String,
    val base: String,
    val branch: String,
    val head: String,
    val indexTree: String,
    val indexHash: String,
    val tree: String,
    val pending: Boolean,
    val files: Long,
    val complete: Boolean,
    val captureRequestId: String? = null,
    val automatic: Boolean? = null,
)

@Serializable
data class WorkflowDeliveryFile(
    val path: String,
    val status: String,
    val added: Long? = null,
    val removed: Long? = null,
    val binary: Boolean? = null,
    val renamedFrom: String? = null,
    val reason: String? = null,
    val complete: Boolean? = null,
)

@Serializable
data class WorkflowDeliveryList(
    val delivery: WorkflowDelivery,
    val files: List<WorkflowDeliveryFile>,
    val total: Long,
    val complete: Boolean? = null,
    val commands: List<WorkItemCommand>? = null,
)

@Serializable
data class WorkItemCommand(
    val command: String,
    val result: String,
    val exitCode: Int? = null,
    val sessionId: String,
    val at: String,
)

@Serializable
data class WorkflowDeliverySymbol(val name: String, val kind: String, val line: Int)

@Serializable
data class WorkflowDeliverySymbols(
    val before: List<WorkflowDeliverySymbol>,
    val after: List<WorkflowDeliverySymbol>,
    val truncated: Boolean,
)

@Serializable
data class WorkflowDeliveryDiff(
    val path: String,
    val before: String? = null,
    val after: String? = null,
    val binary: Boolean,
    val complete: Boolean? = null,
    val symbols: WorkflowDeliverySymbols? = null,
)

@Serializable
data class GitDeliveryPreviewFileRequest(
    val path: String,
    val targetBranch: String,
    val targetHead: String,
    val resultTree: String,
)

@Serializable
data class GitDeliveryPreviewFile(
    val path: String,
    val beforeMode: String,
    val afterMode: String,
    val kind: String,
    val before: String? = null,
    val after: String? = null,
)

@Serializable
data class GitDeliveryPreview(
    val versionId: String,
    val targetProjectId: String,
    val targetBranch: String,
    val targetHead: String,
    val strategy: String,
    val commitPending: Boolean,
    val resultTree: String? = null,
    val files: List<GitCommitFile>,
    val filesTotal: Long,
    val conflicts: List<String>,
    val fileDiff: GitDeliveryPreviewFile? = null,
)
