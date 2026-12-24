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
