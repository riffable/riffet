package riffet.contracts

import kotlinx.serialization.Serializable

/*
 * Something the CLI does on its own inside a conversation (docs/SESSION-JOURNAL.md, 系统活动). It
 * arrives as a `session/update` event with `sessionUpdate: 'activity'`; a later state of the same
 * [NativeActivity.id] is a further event that replaces the earlier one in place.
 *
 * The enums decode an unknown spelling to `UNKNOWN` instead of failing: a newer server may add a
 * kind or a status, and one unreadable activity must not cost the whole transcript.
 */

@Serializable(with = NativeActivityKindSerializer::class)
enum class NativeActivityKind(val wire: String) {
    COMPACTION("compaction"),
    BACKGROUND_TASK("background_task"),
    LOCAL_COMMAND("local_command"),
    MODEL_FALLBACK("model_fallback"),
    UNKNOWN(""),
}

@Serializable(with = NativeActivityStatusSerializer::class)
enum class NativeActivityStatus(val wire: String) {
    RUNNING("running"),
    STOPPING("stopping"),
    COMPLETED("completed"),
    FAILED("failed"),
    STOPPED("stopped"),
    UNKNOWN("unknown");

    /** Still going: the activity can finish, and its elapsed time is still counting. */
    val active: Boolean get() = this == RUNNING || this == STOPPING
}

internal object NativeActivityKindSerializer : LenientEnumSerializer<NativeActivityKind>(
    "NativeActivityKind", NativeActivityKind.entries, NativeActivityKind.UNKNOWN, { it.wire },
)

internal object NativeActivityStatusSerializer : LenientEnumSerializer<NativeActivityStatus>(
    "NativeActivityStatus", NativeActivityStatus.entries, NativeActivityStatus.UNKNOWN, { it.wire },
)

/** `stop.via`: `session` stops every background task of the conversation, not just this one. */
@Serializable
data class NativeActivityStop(val via: String = "protocol") {
    val stopsAll: Boolean get() = via == "session"
}

@Serializable
data class NativeActivityCompaction(
    val trigger: String? = null,
    val preTokens: Long? = null,
    val postTokens: Long? = null,
)

@Serializable
data class NativeActivityTask(
    /** `shell`, `monitor`, `agent`, `workflow` or `terminal`; any other spelling is shown as a plain task. */
    val kind: String? = null,
    val command: String? = null,
    val exitCode: Long? = null,
)

@Serializable
data class NativeContextCommandCategory(
    val id: String,
    val label: String,
    val tokens: Long,
    val percent: Double? = null,
    val role: String? = null,
)

@Serializable
data class NativeContextCommandItem(
    val name: String,
    val tokens: Long? = null,
    val tokensText: String? = null,
    val group: String? = null,
)

@Serializable
data class NativeContextCommandSection(
    val id: String,
    val title: String,
    val command: String? = null,
    val totalItems: Long? = null,
    val totalTokens: Long? = null,
    val items: List<NativeContextCommandItem> = emptyList(),
)

@Serializable
data class NativeContextCommandSuggestion(
    val title: String,
    val savings: String? = null,
    val detail: String? = null,
    val tone: String? = null,
)

@Serializable
data class NativeContextCommandAutoCompact(
    val tokens: Long? = null,
    val note: String? = null,
)

@Serializable
data class NativeContextCommandResult(
    val model: String? = null,
    val used: Long,
    val size: Long,
    val percent: Double? = null,
    val estimated: Boolean? = null,
    val autoCompact: NativeContextCommandAutoCompact? = null,
    val categories: List<NativeContextCommandCategory> = emptyList(),
    val sections: List<NativeContextCommandSection>? = null,
    val suggestions: List<NativeContextCommandSuggestion>? = null,
)

@Serializable
data class NativeCostCommandModelUsage(
    val model: String,
    val inputTokens: Long,
    val outputTokens: Long,
    val cacheReadTokens: Long? = null,
    val cacheWriteTokens: Long? = null,
    val webSearchRequests: Long? = null,
    val costUsd: Double? = null,
    val costText: String? = null,
)

@Serializable
data class NativeCostCommandCodeChanges(
    val added: Long,
    val removed: Long,
)

@Serializable
data class NativeCostCommandResult(
    val totalCostUsd: Double? = null,
    val totalCostText: String,
    val note: String? = null,
    val apiDuration: String? = null,
    val wallDuration: String? = null,
    val codeChanges: NativeCostCommandCodeChanges? = null,
    val models: List<NativeCostCommandModelUsage> = emptyList(),
    val promptCache: String? = null,
    val spendLimit: String? = null,
)

@Serializable
data class NativeCommandResult(
    val kind: String? = null,
    val context: NativeContextCommandResult? = null,
    val cost: NativeCostCommandResult? = null,
)

@Serializable
data class NativeActivityCommand(
    val name: String? = null,
    val args: String? = null,
    val result: NativeCommandResult? = null,
)

@Serializable
data class NativeActivity(
    /** Stable across states and restarts: `${backend}:${nativeId}`. */
    val id: String,
    val kind: NativeActivityKind = NativeActivityKind.UNKNOWN,
    val status: NativeActivityStatus = NativeActivityStatus.UNKNOWN,
    val title: String = "",
    /** A preview of at most 2KB; the full text is `GET /api/sessions/:id/blobs/:blobRef`. */
    val detail: String? = null,
    val blobRef: String? = null,
    val toolCallId: String? = null,
    val startedAt: String? = null,
    val endedAt: String? = null,
    val durationMs: Long? = null,
    /** Absent when it cannot be stopped. */
    val stop: NativeActivityStop? = null,
    val compaction: NativeActivityCompaction? = null,
    val task: NativeActivityTask? = null,
    val command: NativeActivityCommand? = null,
    val modelFallback: NativeModelFallback? = null,
)
