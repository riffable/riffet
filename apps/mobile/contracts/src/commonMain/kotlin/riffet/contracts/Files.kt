package riffet.contracts

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/* Ported from packages/contracts/src/index.ts: filesystem, git, checkpoint and settings types. */

@Serializable
data class FileEntry(
    val path: String,
    val name: String,
    val kind: FileEntryKind,
    val size: Long? = null,
    val modifiedAt: String? = null,
)

@Serializable
enum class FileEntryKind {
    @SerialName("file") FILE,
    @SerialName("directory") DIRECTORY,
}

@Serializable
data class FilePreview(
    val path: String,
    val content: String,
    val hash: String,
    val size: Long,
    val binary: Boolean,
    val truncated: Boolean,
    val image: FilePreviewImage? = null,
    val render: FilePreviewRender? = null,
    /** UTF-8 text read whole, which a server with `file-write-v1` saves (`RiffetApi.saveFile`). */
    val editable: Boolean = false,
)

@Serializable
data class FilePreviewRender(val kind: String)

/** A file as just written: the hash the next save names as `expectedHash`. */
@Serializable
data class FileVersion(val path: String, val hash: String, val size: Long)

@Serializable
data class FilePreviewImage(val mimeType: String)

@Serializable
data class SearchHit(
    val path: String,
    val line: Long,
    val text: String,
)

/** `added`/`removed` count lines against HEAD; both are absent for binary or uncounted files. */
@Serializable
data class GitEntry(
    val path: String,
    val originalPath: String? = null,
    val index: String,
    val worktree: String,
    val added: Long? = null,
    val removed: Long? = null,
)

@Serializable
data class GitStatus(
    val branch: String,
    val entries: List<GitEntry>,
    val root: String,
    val added: Long? = null,
    val removed: Long? = null,
    /** The main line the branch can be compared with (`origin/main`, say); absent on that line itself. */
    val base: String? = null,
)

@Serializable
data class GitDiff(
    val path: String,
    val before: String,
    val after: String,
    val patch: String,
    val binary: Boolean,
    val truncated: Boolean? = null,
    /** Present when line ranges can be staged, unstaged or discarded; sent back so a stale request is refused. */
    val version: String? = null,
)

@Serializable
data class Checkpoint(
    val id: String,
    val projectId: String,
    val sessionId: String? = null,
    /** The turn this checkpoint was taken before, for the per-turn checkpoints of a conversation. */
    val runId: String? = null,
    val title: String,
    val createdAt: String,
    val files: Long,
    val excluded: List<String>,
    /** Holds only the files it lists; taken before a discard, so restoring it undoes the discard. */
    val partial: Boolean? = null,
)

@Serializable
data class CheckpointChange(
    val path: String,
    val kind: CheckpointChangeKind,
    val beforeHash: String? = null,
    val afterHash: String? = null,
)

@Serializable
enum class CheckpointChangeKind {
    @SerialName("added") ADDED,
    @SerialName("modified") MODIFIED,
    @SerialName("deleted") DELETED,
}

@Serializable
data class WorktreeInfo(
    val path: String,
    val branch: String? = null,
    val head: String,
    val bare: Boolean? = null,
    val current: Boolean? = null,
    val managed: Boolean? = null,
    val createdAt: String? = null,
)

@Serializable
data class ConfigFile(
    val id: String,
    val label: String,
    val path: String,
    val scope: ConfigScope,
    val kind: ConfigKind,
    val exists: Boolean,
    val content: String? = null,
    val hash: String? = null,
)

@Serializable
enum class ConfigScope {
    @SerialName("project") PROJECT,
    @SerialName("user") USER,
}

@Serializable
enum class ConfigKind {
    @SerialName("rules") RULES,
    @SerialName("skills") SKILLS,
    @SerialName("commands") COMMANDS,
    @SerialName("mcp") MCP,
    @SerialName("hooks") HOOKS,
    @SerialName("cli") CLI,
    @SerialName("worktrees") WORKTREES,
}

/* --------------------------------------------------------------------------------------------- */
/* Bootstrap and settings, as returned by `GET /api/bootstrap` and `GET /api/settings`.           */
/* --------------------------------------------------------------------------------------------- */

@Serializable
data class Bootstrap(
    val projects: List<Project>,
    val sessions: List<Session>,
    val terminals: List<TerminalInfo>,
    val settings: AppSettings,
    /** Present for cookie-authenticated browsers; a Bearer client never uses it. */
    val csrfToken: String? = null,
    /** Absent from a server that predates 个人资料. */
    val owner: OwnerInfo? = null,
    /** The server's protocol features; absent from one that predates them. */
    val protocol: BootstrapProtocol? = null,
    /** The list revisions this snapshot was read at (`list-delta`); absent from an older server. */
    val revisions: ListRevisions? = null,
    /** Task summaries; absent from a server without the task board. */
    val workItemSummaries: List<WorkItemSummary>? = null,
    /** Standing team members (docs/TEAM.md); absent from an older server. */
    val teamMembers: List<AgentMember>? = null,
    /** This server's stable id (`server-links-v1`); absent from older servers or linked replies. */
    val serverId: String? = null,
    /** This server first, then its linked peers (`server-links-v1`); absent from older servers or linked replies. */
    val servers: List<ServerInfo>? = null,
    /** Ordered, limited team roster for a negotiated linked reply. */
    val linkedTeamMembers: List<LinkedTeamMember>? = null,
)

/** A task as the conversation list shows it; [status] stays a string so a new status does not break decoding. */
@Serializable
data class WorkItemSummary(val id: String, val number: Long = 0, val status: String)

/** The session and its task after a successful conversion. */
@Serializable
data class SessionWorkItemResult(val session: Session, val workItem: WorkItemSummary)

@Serializable
data class ListRevisions(val sessions: Long, val terminals: Long, val projects: Long, val workItems: Long? = null)

/** `GET /api/sessions?since=`: the sessions changed after that revision, or the whole list when [full]. */
@Serializable
data class SessionListDelta(
    val revision: Long,
    val full: Boolean? = null,
    val sessions: List<Session>,
    /** No longer in this client's list; whether they are deleted is the 410 `SESSION_DELETED` answer. */
    val removed: List<String>? = null,
)

@Serializable
data class BootstrapProtocol(val version: Int = 0, val features: List<String> = emptyList())

@Serializable
data class AppSettings(
    val taskWorkspaceRoot: String? = null,
    val editorCommand: String? = null,
    val defaultModel: String? = null,
    val defaultMode: String? = null,
    val notifications: Boolean? = null,
    val allowOutsideRead: Boolean? = null,
    val cursorCli: CursorCliSettings? = null,
    val defaultBackendId: NativeBackendId? = null,
    val nativeBackendDefaults: Map<NativeBackendId, NativeBackendDefaults>? = null,
    /** `send` (default: Enter sends, Shift+Enter breaks the line) or `newline` (Enter breaks the line, Cmd/Ctrl+Enter sends). Account-wide. */
    val composerEnterBehavior: String? = null,
    /** `queue` (default) or `steer` for ordinary sends while a task runs. Account-wide. */
    val composerRunningBehavior: String? = null,
    /** Shows send later beside the composer's send button. Off unless set. */
    val composerSendLater: Boolean? = null,
    /** Session view choices by element id (true shows, false hides); absent ids follow the defaults, a save merges per key. */
    val sessionView: Map<String, Boolean>? = null,
    /** The gateway model for each side job (titles, handoff summaries); a missing purpose uses none. */
    val auxiliaryModels: AuxiliaryModels? = null,
    /** Minutes an unused conversation CLI may sit idle before the server stops it; null is 360, 0 never. */
    val idleReclaimMinutes: Int? = null,
    /** MiB the conversation CLIs may hold together; past it the least recently used idle ones stop. null is 4096, 0 no limit. */
    val maxAgentMemoryMb: Int? = null,
    /** Quick chat retention, open mode and presets; null means the server's defaults. */
    val quickChat: QuickChatSettings? = null,
    /** [defaultBackendId] and the plugin entries of [nativeBackendDefaults], for ids the enum cannot hold; see [AgentIds]. */
    val defaultAgentId: String? = null,
    val agentDefaults: Map<String, NativeBackendDefaults>? = null,
    /** Ordered ids of the pages the sidebar pins; null is the default set. Account-wide. */
    val sidebarPinned: List<String>? = null,
    /** The 团队 order the reader arranged on Web; ids it misses follow in the default order. Account-wide. */
    val teamMemberOrder: List<String>? = null,
    /** The agent and model the 助理 starts with, on every device. */
    val assistant: AssistantSettings? = null,
    /** 任务看板: whether composer conversations open tasks, and the agent and model a new task starts with. */
    val workItems: WorkItemSettings? = null,
    /** The model for each plugin-declared use, keyed by use id (`<pluginId>/<name>`). */
    val pluginModels: Map<String, AuxiliaryModelRef>? = null,
    /** 语音输入; voice input is on when it names a recognizer. */
    val voiceInput: VoiceInputSettings? = null,
    /** 对话规则; workbench-managed rules injected per session/context and toggled off via `Session.extensionsOff`. */
    val conversationRules: List<ConversationRule>? = null,
) {
    /** The Agent new sessions start on, built-in or a plugin's; null when none was chosen. */
    val defaultAgent: String? get() = defaultAgentId ?: defaultBackendId?.let(AgentIds::wire)

    /** What was saved for an Agent, whichever kind it is. */
    fun defaultsFor(agent: String): NativeBackendDefaults? =
        agentDefaults?.get(agent) ?: AgentIds.builtin(agent)?.let { nativeBackendDefaults?.get(it) }
}

/** One model per side job: [default] is the fast fallback for auxiliary tasks, [title] writes conversation titles, [handoff] the summary a handoff opens with, [chat] starts new quick chats, [summary] the canvas's turn summaries. */
@Serializable
data class AuxiliaryModels(
    val default: AuxiliaryModelRef? = null,
    val title: AuxiliaryModelRef? = null,
    val handoff: AuxiliaryModelRef? = null,
    val chat: AuxiliaryModelRef? = null,
    val summary: AuxiliaryModelRef? = null,
)

/**
 * A quick chat preset, shown as a chat mode (`preset:<id>`). [id] is server-validated
 * (`[a-z0-9-]{1,32}`), [name] is at most 20 characters and [prompt] at most 4000.
 */
@Serializable
data class QuickChatPreset(val id: String, val name: String, val prompt: String)

/**
 * Quick chat settings. [retentionDays] null is 7, 0 never, and the server caps it at 365.
 * [openMode] is `sheet` (default) or `page`; [presets] is the effective list the server always
 * returns, with null only from a server that predates presets.
 */
@Serializable
data class QuickChatSettings(
    val retentionDays: Int? = null,
    val openMode: String? = null,
    val presets: List<QuickChatPreset>? = null,
)

/**
 * A model behind one backend profile's gateway, as `AppSettings.auxiliaryModels` stores it. [agentId]
 * carries a plugin Agent, which [backendId] cannot (see `AgentWire`); build one with [of], and read
 * either kind back with [agent].
 */
@Serializable
data class AuxiliaryModelRef(val backendId: NativeBackendId, val profileId: String, val model: String) {
    /** The wire value, decoded or set by [of]; a plugin Agent's raw id, read back with [agent]. */
    var agentId: String? = null

    val agent: String get() = agentId ?: AgentIds.wire(backendId)

    companion object {
        /** [backendId]'s stand-in when [agentId] names a plugin: never read directly, only through [agent]. */
        private val STAND_IN = NativeBackendId.PI

        /** Builds the right shape for any Agent id, built-in or a plugin's. */
        fun of(agentId: String, profileId: String, model: String): AuxiliaryModelRef {
            val builtin = AgentIds.builtin(agentId)
            val ref = AuxiliaryModelRef(builtin ?: STAND_IN, profileId, model)
            if (builtin == null) ref.agentId = agentId
            return ref
        }
    }
}

/**
 * One choice for an auxiliary model, with the profile it is listed under and its transport (`http` or
 * `cli-process`). [agentId] carries a plugin Agent, which [backendId] cannot (see `AgentWire`); [agent]
 * reads either kind.
 */
@Serializable
data class AuxiliaryModelOption(
    val backendId: NativeBackendId,
    val profileId: String,
    val model: String,
    val profileName: String,
    val transport: String? = null,
    val agentId: String? = null,
) {
    val agent: String get() = agentId ?: AgentIds.wire(backendId)
}

/** `GET /api/projects/:id/archive?check=1`: what a ZIP of [name] would hold. */
@Serializable
data class ArchiveInfo(val name: String, val files: Long, val bytes: Long)

@Serializable
data class CursorCliSettings(
    val executable: String? = null,
    val configDir: String? = null,
    val apiEndpoint: String? = null,
    val agentEndpoint: String? = null,
    val disableAutoUpdate: Boolean? = null,
    /** Read-only status of the server-saved key. */
    val hasApiKey: Boolean? = null,
)

@Serializable
data class NativeBackendDefaults(
    val profileId: String? = null,
    val model: String? = null,
    val mode: String? = null,
    val approval: String? = null,
    /** Read-only: provider id to the last full selection picked on it. The server keeps it and ignores a sent value. */
    val profileModels: Map<String, String>? = null,
)

/** `GET /api/sessions/:id/native/models` returns the CLI's own model list. */
@Serializable
data class NativeModelOption(
    val value: String,
    val name: String,
)

/* --------------------------------------------------------------------------------------------- */
/* Publishing: branch state, push, pull request and worktree merge.                               */
/* --------------------------------------------------------------------------------------------- */

/** `upstream` is absent until the branch is first pushed; `ahead`/`behind` then count against it. */
@Serializable
data class BranchInfo(
    val branch: String,
    val head: String? = null,
    val upstream: String? = null,
    val ahead: Long = 0,
    val behind: Long = 0,
    val remotes: List<String> = emptyList(),
)

@Serializable
data class PushResult(val branch: BranchInfo, val output: String = "")

/** [strategy] is `merge` or `squash`. */
@Serializable
data class MergeResult(
    val merged: Boolean,
    val strategy: String,
    val branch: String,
    val into: String,
    val head: String? = null,
    val commits: Long = 0,
    val removedWorktree: Boolean? = null,
)

/** [state] is `pending`, `success`, `failure`, `neutral` or `skipped`. */
@Serializable
data class PullRequestCheck(val name: String, val state: String, val url: String? = null)

/** [state] is `none` when the repository runs no checks on the pull request; otherwise a check state. */
@Serializable
data class PullRequestChecks(val state: String = "none", val items: List<PullRequestCheck> = emptyList())

/** [state] is `OPEN`, `CLOSED` or `MERGED`. */
@Serializable
data class PullRequestInfo(
    val number: Long,
    val url: String,
    val title: String,
    val state: String,
    val isDraft: Boolean = false,
    val headRefName: String,
    val baseRefName: String,
    val mergeable: String? = null,
    val reviewDecision: String? = null,
    val checks: PullRequestChecks = PullRequestChecks(),
)

/** `pullRequest` is null when the branch has none yet. */
@Serializable
data class PullRequestStatus(val branch: BranchInfo, val pullRequest: PullRequestInfo? = null)
