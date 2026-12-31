package riffet.ui.state

import kotlin.concurrent.Volatile
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.StateFlow
import riffet.cache.ListCache
import riffet.contracts.AgentMember
import riffet.contracts.LinkedServerStatus
import riffet.contracts.LinkedTeamMember
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.i18n.L10n
import riffet.shared.RiffetApi
import riffet.shared.createIdleSession
import riffet.shared.isAssistant

/** One installed link's list snapshots, revisions and in-flight reads. */
internal class PeerList(
    val serverId: String,
    val api: RiffetApi,
    val cache: ListCache?,
    scope: CoroutineScope,
    background: CoroutineContext,
    unauthenticated: StateFlow<Boolean>,
    bootstrap: (PeerList) -> Job,
    onWorkItems: () -> Unit,
    onFailure: (PeerList) -> Unit,
    onSessions: (PeerList, List<Session>?, List<String>) -> Unit,
) {
    var projects: List<Project> = emptyList()
    var sessions: List<Session> = emptyList()
    var teamMembers: List<AgentMember>? = null
        private set
    var teamWrites = 0L
        private set
    var loaded: Boolean = false
    var bootstrapSucceeded: Boolean = false
    var status: LinkedServerStatus = LinkedServerStatus.LOADING
    var projectsRevision: Long? = null
    var projectsRevisionLoaded: Boolean = false
    var requestedProjectsRevision: Long? = null
    var projectReads = 0L
    var projectApplied = 0L
    var projectWrites = 0L
    var refreshJob: Job? = null
    var projectRefreshJob: Job? = null
    var saveJob: Job? = null
    @Volatile var retired: Boolean = false
    val workItems = WorkItemReads(
        scope, api, background,
        enabled = { !retired && !unauthenticated.value },
        bootstrap = { refreshJob?.takeIf { it.isActive } },
        onChange = onWorkItems,
    )
    val reads = SessionReads(
        scope, api, background,
        enabled = { !retired && !unauthenticated.value },
        bootstrap = { refreshJob?.takeIf { it.isActive } ?: if (!bootstrapSucceeded) bootstrap(this) else null },
        held = { sessions },
        onFailure = { onFailure(this) },
        onAnswer = { next, removed -> onSessions(this, next, removed) },
    )

    fun acceptTeamBootstrap(writesAtStart: Long, members: List<LinkedTeamMember>?) {
        if (writesAtStart == teamWrites) teamMembers = members?.map(LinkedTeamMember::forDisplay)
    }

    fun replaceTeam(members: List<LinkedTeamMember>) {
        teamWrites++
        teamMembers = members.map(LinkedTeamMember::forDisplay)
    }

    private var cachedProjectsRef: List<Project>? = null
    private var cachedSessionsRef: List<Session>? = null
    private var cachedTeamRef: List<AgentMember>? = null
    private var cachedHiddenIds: Set<String> = emptySet()
    internal var cachedKeptProjects: List<Project> = emptyList()
        private set
    internal var cachedKeptSessions: List<Session> = emptyList()
        private set
    private var locatedProjectsRef: List<Project>? = null
    private var locatedSessionsRef: List<Session>? = null
    private var locatedWorkItemsRef: List<riffet.contracts.WorkItemSummary>? = null

    fun hiddenProjectIds(): Set<String> {
        if (cachedProjectsRef === projects && cachedTeamRef === teamMembers) return cachedHiddenIds
        val hidden = projects.asSequence()
            .filter { project -> project.system != null && teamMembers.orEmpty().none { it.ownsAssistantProject(project) } }
            .mapTo(HashSet()) { it.id }
        cachedProjectsRef = projects
        cachedTeamRef = teamMembers
        cachedHiddenIds = hidden
        cachedKeptProjects = if (hidden.isEmpty()) projects else projects.filterNot { it.id in hidden }
        cachedSessionsRef = null
        return hidden
    }

    /** Updates cached kept projects/sessions and registers routes only when this peer's lists actually changed. */
    fun syncProjection(locator: riffet.shared.ObjectServerLocator) {
        val hidden = hiddenProjectIds()
        if (cachedSessionsRef !== sessions) {
            cachedKeptSessions = if (hidden.isEmpty()) sessions else sessions.filterNot { it.projectId in hidden }
            cachedSessionsRef = sessions
        }
        if (locatedProjectsRef !== cachedKeptProjects) {
            locator.locate(cachedKeptProjects.map { it.id }, serverId)
            locatedProjectsRef = cachedKeptProjects
        }
        if (locatedSessionsRef !== cachedKeptSessions) {
            locator.locate(cachedKeptSessions.map { it.id }, serverId)
            locator.locate(cachedKeptSessions.mapNotNull { it.origin?.groupId }, serverId)
            locatedSessionsRef = cachedKeptSessions
        }
        val items = workItems.items
        if (locatedWorkItemsRef !== items) {
            if (items != null) locator.locate(items.map { it.id }, serverId)
            locatedWorkItemsRef = items
        }
    }

    suspend fun createMemberSession(
        memberId: String,
        projectId: String,
        clientSessionId: String,
        current: () -> Boolean,
    ): Session {
        fun requireValidTarget() {
            val member = teamMembers.orEmpty().firstOrNull { it.id == memberId }
            if (!current() || member == null || projects.allowedLinkedMemberProject(member, projectId) == null) {
                throw CancellationException("Server selection changed")
            }
        }

        requireValidTarget()
        val session = api.createIdleSession(projectId, memberId, clientSessionId)
        requireValidTarget()
        check(session.id == clientSessionId && session.projectId == projectId &&
            session.agentMemberId == memberId && session.kind == SessionKind.NATIVE
        ) { L10n.uiText("composer.error.unknownResult") }
        reads.invalidate()
        return session
    }
}

/** Resolves a current project in the member's scope, including worktrees of bound projects. */
internal fun List<Project>.allowedLinkedMemberProject(member: AgentMember, projectId: String?): Project? {
    if (member.archivedAt != null || projectId == null) return null
    val project = firstOrNull { it.id == projectId && it.archivedAt == null } ?: return null
    if (member.scope.kind != "project") return project.takeIf { member.ownsAssistantProject(it) }
    if (project.system != null) return null
    val bound = member.scope.projectIds.orEmpty()
    val visited = mutableSetOf<String>()
    var current = project
    while (visited.add(current.id)) {
        if (current.id in bound) return project
        val originId = current.worktree?.originProjectId ?: return null
        current = firstOrNull { it.id == originId } ?: return null
    }
    return null
}

private fun AgentMember.ownsAssistantProject(project: Project): Boolean =
    (scope.kind == "personal" || scope.kind == "global") && project.isAssistant && project.id == projectId &&
        (project.agentMemberId == null || project.agentMemberId == id)

/** Only identity fields come from linked servers. Local profile, settings and permissions stay absent. */
private fun LinkedTeamMember.forDisplay(): AgentMember = AgentMember(
    id = id,
    name = name,
    projectId = projectId,
    avatar = avatar,
    scope = scope,
    createdAt = "",
    updatedAt = "",
)
