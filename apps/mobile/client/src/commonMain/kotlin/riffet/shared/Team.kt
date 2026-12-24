package riffet.shared

import io.ktor.http.encodeURLParameter
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import riffet.contracts.AgentMember
import riffet.contracts.AgentMemberAvatarInput
import riffet.contracts.AgentMemberBudget
import riffet.contracts.AgentMemberCapabilities
import riffet.contracts.AgentMemberCreate
import riffet.contracts.AgentMemberMemorySettings
import riffet.contracts.AgentMemberScope
import riffet.contracts.AgentMemberTarget
import riffet.contracts.AgentMemberUpdate
import riffet.contracts.AgentMemberUserProfile
import riffet.contracts.AssistantDelegation
import riffet.contracts.AssistantDelegations
import riffet.contracts.AssistantInstructions
import riffet.contracts.AssistantInstructionsUpdate
import riffet.contracts.AssistantMemory
import riffet.contracts.AssistantPack
import riffet.contracts.AssistantPacks
import riffet.contracts.AssistantRunUsage
import riffet.contracts.AssistantSettingsUpdate
import riffet.contracts.LINKED_TEAM_FEATURE
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.ui.state.SessionListState
import riffet.ui.sessionlist.UNLISTED_ORIGINS
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.isUnread
import riffet.ui.sessionlist.sortSessions

/* Team members (docs/TEAM.md): the `/api/team/…` routes and what the 团队 tab derives from the lists. */

/** One file the member left in its `files/` folder. */
@Serializable
data class AgentMemberFile(val path: String, val size: Long = 0, val modifiedAt: String)

@Serializable
private data class AgentMemberFiles(val files: List<AgentMemberFile> = emptyList())

/** `POST /api/team/members`. */
@Throws(Exception::class)
suspend fun RiffetApi.createTeamMember(input: AgentMemberCreate): AgentMember = post("/api/team/members", wireBody(input)).decode()

/** Diff against the snapshot the editor opened. The server merges individual target and permission keys. */
@Throws(Exception::class)
suspend fun RiffetApi.updateTeamMember(
    member: AgentMember, name: String, description: String, emoji: String?,
    scope: AgentMemberScope, target: AgentMemberTarget?,
    capabilities: AgentMemberCapabilities, dispatch: String, consolidation: Boolean,
    dailyRuns: Int, toolGroups: List<String>?,
): AgentMember {
    val previous = member.target
    val selection = target?.let {
        buildJsonObject {
            fun field(key: String, old: String?, value: String?) {
                val next = value?.takeIf(String::isNotBlank)
                if (old != next) put(key, next?.let(::JsonPrimitive) ?: JsonNull)
            }
            field("backendId", previous?.backendId, it.backendId)
            field("profileId", previous?.profileId, it.profileId)
            field("model", previous?.model, it.model)
            field("permissionMode", previous?.permissionMode, it.permissionMode)
        }.takeIf { changes -> changes.isNotEmpty() }
    }
    val permissions = buildJsonObject {
        val old = member.capabilities
        if (capabilities.workspace != old.workspace) put("workspace", JsonPrimitive(capabilities.workspace))
        if (capabilities.orchestrate != old.orchestrate) put("orchestrate", JsonPrimitive(capabilities.orchestrate))
        if (capabilities.delegations != old.delegations) put("delegations", JsonPrimitive(capabilities.delegations))
        if (capabilities.workbenchAdmin != old.workbenchAdmin) put("workbenchAdmin", JsonPrimitive(capabilities.workbenchAdmin))
    }
    val changes = AgentMemberUpdate(
        name = name.trim().takeIf { it != member.name },
        description = description.trim().takeIf { it != member.description.orEmpty() },
        avatar = emoji?.takeIf { it.isNotBlank() && it != member.avatar?.value }?.let { AgentMemberAvatarInput("emoji", it) },
        scope = scope.takeIf { it != member.scope },
        target = selection,
        capabilities = permissions.takeIf { it.isNotEmpty() },
        dispatch = dispatch.takeIf { it != (member.dispatch ?: "edits") },
        memory = AgentMemberMemorySettings(consolidation).takeIf { it != member.memory },
        budget = AgentMemberBudget(dailyRuns).takeIf { it != member.budget },
        toolGroups = toolGroups?.takeIf { it != member.toolGroups.orEmpty() },
    )
    return patch("/api/team/members/${member.id.enc()}", wireBody(changes)).decode()
}

@Throws(Exception::class)
suspend fun RiffetApi.setTeamMemberPinned(id: String, pinned: Boolean): AgentMember =
    patch("/api/team/members/${id.enc()}", wireBody(AgentMemberUpdate(pinned = pinned))).decode()

/** Stops its background runs and takes it off the list; memory and conversations stay. */
@Throws(Exception::class)
suspend fun RiffetApi.archiveTeamMember(id: String): AgentMember =
    patch("/api/team/members/${id.enc()}", wireBody(AgentMemberUpdate(archived = true))).decode()

/** The Agent, provider and model the member's composer started a conversation with, so every device opens on them. */
@Throws(Exception::class)
suspend fun RiffetApi.rememberMemberTarget(id: String, backendId: String, profileId: String?, model: String?): AgentMember =
    patch("/api/team/members/${id.enc()}", wireBody(AgentMemberUpdate(target = buildJsonObject {
        put("backendId", JsonPrimitive(backendId))
        put("profileId", profileId?.let(::JsonPrimitive) ?: JsonNull)
        put("model", model?.takeIf { it.isNotBlank() }?.let(::JsonPrimitive) ?: JsonNull)
    }))).decode()

/** `DELETE /api/team/members/:id`. */
@Throws(Exception::class)
suspend fun RiffetApi.deleteTeamMember(id: String) {
    delete("/api/team/members/${id.enc()}")
}

/** `GET /api/team/members/:id/instructions`: the member's `AGENTS.md`. */
@Throws(Exception::class)
suspend fun RiffetApi.memberInstructions(id: String): AssistantInstructions = get("/api/team/members/${id.enc()}/instructions").decode()

/** A null [text] restores Riffet's own. */
@Throws(Exception::class)
suspend fun RiffetApi.saveMemberInstructions(id: String, text: String?): AssistantInstructions =
    put("/api/team/members/${id.enc()}/instructions", wireBody(AssistantInstructionsUpdate(AssistantSettingsUpdate.clearable(text)))).decode()

@Throws(Exception::class)
suspend fun RiffetApi.memberMemory(id: String): AssistantMemory = get("/api/team/members/${id.enc()}/memory").decode()

@Throws(Exception::class)
suspend fun RiffetApi.forgetTeamMemberMemory(id: String, name: String) {
    delete("/api/team/members/${id.enc()}/memory/${name.enc()}").discard()
}

@Throws(Exception::class)
suspend fun RiffetApi.teamUserProfile(): AgentMemberUserProfile = get("/api/team/user-profile").decode()

@Throws(Exception::class)
suspend fun RiffetApi.saveTeamUserProfile(text: String): AgentMemberUserProfile =
    put("/api/team/user-profile", buildJsonObject { put("text", JsonPrimitive(text)) }).decode()

@Throws(Exception::class)
suspend fun RiffetApi.memberFiles(id: String): List<AgentMemberFile> =
    get("/api/team/members/${id.enc()}/files").decode<AgentMemberFiles>().files

/** A file's absolute URL, for a download that sends the same credentials. */
fun RiffetApi.memberFileUrl(id: String, path: String): String = "$baseUrl/api/team/members/${id.enc()}/file?path=${path.encodeURLParameter()}"

/** An image avatar's absolute URL; null for an emoji or no avatar. */
fun RiffetApi.memberAvatarUrl(member: AgentMember): String? {
    val url = member.avatar?.takeIf { it.kind == "image" }?.url ?: return null
    if (targetServerId == null) return if (url.startsWith("http")) url else "$baseUrl$url"
    if (LINKED_TEAM_FEATURE !in config.features) return null
    val prefix = "/api/team/members/${member.id.enc()}/avatar?v="
    if (!url.startsWith(prefix) || !url.removePrefix(prefix).matches(avatarVersion)) return null
    return resolveUrl("$url&features=${negotiatedFeatures.encodeURLParameter()}")
}

private val avatarVersion = Regex("[0-9a-f]{12}")

/** The member's delegations; one whose capabilities leave delegations off answers an empty list. */
@Throws(Exception::class)
suspend fun RiffetApi.memberDelegations(id: String): List<AssistantDelegation> =
    get("/api/team/members/${id.enc()}/delegations").decode<AssistantDelegations>().delegations

/** `GET /api/team/delegations`: what the team's members follow over time. */
@Throws(Exception::class)
suspend fun RiffetApi.teamDelegations(): List<AssistantDelegation> =
    get("/api/team/delegations").decode<AssistantDelegations>().delegations

/** `POST /api/team/delegations/:id/end`. */
@Throws(Exception::class)
suspend fun RiffetApi.endTeamDelegation(id: String): AssistantDelegation =
    post("/api/team/delegations/${id.enc()}/end").decode()

/** `GET /api/team/packs`: Riffet's capability packs and the owner's own, installed or not. */
@Throws(Exception::class)
suspend fun RiffetApi.teamPacks(): List<AssistantPack> =
    get("/api/team/packs").decode<AssistantPacks>().packs

/** `PUT /api/team/packs/:id`: adds one of Riffet's packs and returns the list after. */
@Throws(Exception::class)
suspend fun RiffetApi.addTeamPack(id: String): List<AssistantPack> =
    put("/api/team/packs/${id.enc()}").decode<AssistantPacks>().packs

/** `DELETE /api/team/packs/:id`: removes a pack's folder (memory stays) and returns the list after. */
@Throws(Exception::class)
suspend fun RiffetApi.removeTeamPack(id: String): List<AssistantPack> =
    delete("/api/team/packs/${id.enc()}").decode<AssistantPacks>().packs

/** `GET /api/team/runs/usage`: what the background runs cost lately. */
@Throws(Exception::class)
suspend fun RiffetApi.teamRunUsage(): AssistantRunUsage =
    get("/api/team/runs/usage").decode()

/* ---------------------------------------------------------------------------------------------- */
/* Derived from the lists                                                                         */
/* ---------------------------------------------------------------------------------------------- */

/** The web sidebar's order: pinned, then by creation; it does not follow activity. */
fun sortTeamMembers(members: List<AgentMember>): List<AgentMember> = members
    .filter { it.archivedAt == null }
    .sortedWith(compareBy<AgentMember>({ it.pinned != true }, { it.createdAt }))

/**
 * [sortTeamMembers] with the saved `AppSettings.teamMemberOrder`: listed members first in that
 * order, the rest after them in the default order (`sortTeamMembers` in apps/web/src/app/work-items/assistant.ts).
 */
fun sortTeamMembers(members: List<AgentMember>, order: List<String>?): List<AgentMember> {
    val sorted = sortTeamMembers(members)
    if (order.isNullOrEmpty()) return sorted
    val rank = HashMap<String, Int>()
    order.forEachIndexed { index, id -> rank.getOrPut(id) { index } }
    return sorted.sortedBy { rank[it.id] ?: Int.MAX_VALUE }
}

/** Matches TEAM_MEMBER_ORDER_MAX in packages/contracts/src/settings.ts. */
private const val TEAM_MEMBER_ORDER_MAX = 128

/** Keeps hidden member IDs after the new visible order, preserving their relative order. */
fun reorderTeamMembers(currentOrder: List<String>, nextVisibleIds: List<String>): List<String> =
    (nextVisibleIds.asSequence() + currentOrder.asSequence()).distinct().take(TEAM_MEMBER_ORDER_MAX).toList()

/** Moves a visible member to the top of the shared order. */
fun moveTeamMemberToTop(currentOrder: List<String>, visibleIds: List<String>, id: String): List<String> =
    if (id in visibleIds) reorderTeamMembers(currentOrder, listOf(id) + visibleIds) else currentOrder

/**
 * The member's conversations in sidebar order: the ones it owns, and for a member with its own project the
 * conversations there that nobody else owns. Background runs and archived ones are left out.
 */
fun memberSessions(member: AgentMember, sessions: List<Session>): List<Session> =
    memberSessions(member, sessions, emptyMap())

fun memberSessions(member: AgentMember, list: SessionListState): List<Session> =
    memberSessions(member, list.sessions, list.objectServers)

// Member IDs such as "default" can occur on every server. Only the entry supplies the team.
private fun memberSessions(member: AgentMember, sessions: List<Session>, owners: Map<String, String>): List<Session> = sessions
    .filter { session ->
        session.archivedAt == null && session.origin?.kind != "assistant" &&
            session.id !in owners && session.projectId !in owners && (
                session.agentMemberId == member.id ||
                member.scope.kind != "project" && session.agentMemberId == null && session.origin?.kind != "call" && session.projectId == member.projectId
            )
    }
    .let(::sortSessions)

/** What a member's row in the 团队 list shows on its right: one mark, the most urgent. */
enum class MemberRowMark { NONE, WAITING, RUNNING, UNREAD }

/** The conversation a member's row speaks for and its mark: waiting on you, running, unread, else its newest. */
data class MemberRowState(val session: Session?, val mark: MemberRowMark)

fun memberRowState(
    member: AgentMember,
    list: SessionListState,
): MemberRowState = memberRowState(member, list.projects, list.sessions, list.teamMembers ?: listOf(member), list.objectServers)

fun memberRowState(
    member: AgentMember,
    projects: List<Project>,
    sessions: List<Session>,
    members: List<AgentMember> = listOf(member),
    objectServers: Map<String, String> = emptyMap(),
): MemberRowState {
    val owned = memberSessions(member, sessions, objectServers)
    owned.firstOrNull { it.state == SessionState.WAITING }?.let { return MemberRowState(it, MemberRowMark.WAITING) }
    val sessionsById by lazy { sessions.associateBy { it.id } }
    sessions.asSequence()
        .filter { it.archivedAt == null && it.state == SessionState.WAITING && it.agentMemberId == null }
        .filter { call ->
            val callerId = call.callOriginSessionId ?: return@filter false
            val caller = sessionsById[callerId] ?: return@filter false
            // The team list describes the entry server's members. Linked servers can reuse member IDs.
            caller.id !in objectServers && caller.projectId !in objectServers &&
                memberOf(caller, projects, members)?.id == member.id
        }
        .maxByOrNull(::activityAt)
        ?.let { return MemberRowState(it, MemberRowMark.WAITING) }
    owned.firstOrNull { it.state == SessionState.RUNNING || it.state == SessionState.STARTING || it.state == SessionState.CANCELLING }
        ?.let { return MemberRowState(it, MemberRowMark.RUNNING) }
    owned.firstOrNull(::isUnread)?.let { return MemberRowState(it, MemberRowMark.UNREAD) }
    return MemberRowState(owned.firstOrNull(), MemberRowMark.NONE)
}

/** Conversations blocked on the reader, by the tab that lists them: 任务's own, and the team members'. */
data class WaitingCounts(val tasks: Int, val team: Int)

/**
 * [WaitingCounts] for the tab badges. With a [team] (the server has members) a member's conversations are counted
 * under 团队, as 任务 leaves them out. This includes Agent calls opened by a member's conversation.
 */
fun waitingCounts(sessions: List<Session>, projects: List<Project>, team: Boolean): WaitingCounts {
    val memberSessionIds = if (team) memberSessionIds(sessions, projects) else emptySet()
    var tasks = 0
    var members = 0
    for (session in sessions) {
        if (session.state != SessionState.WAITING || session.archivedAt != null) continue
        if (session.id in memberSessionIds || session.callOriginSessionId in memberSessionIds) members++
        else if (session.origin?.kind !in UNLISTED_ORIGINS) tasks++
    }
    return WaitingCounts(tasks, members)
}

internal fun memberSessionIds(sessions: List<Session>, projects: List<Project>): Set<String> {
    val memberProjects = projects.asSequence().filter { it.isAssistant }.mapTo(HashSet()) { it.id }
    return sessions.asSequence()
        .filter { it.agentMemberId != null || it.projectId in memberProjects }
        .mapTo(HashSet()) { it.id }
}

internal val Session.callOriginSessionId: String?
    get() = origin?.takeIf { it.kind == "call" }?.sessionId

/**
 * The member a conversation belongs to: the one it names, else the owner of its standing project. Null for an
 * ordinary conversation.
 */
fun memberOf(session: Session, list: SessionListState): AgentMember? {
    if (session.id in list.objectServers || session.projectId in list.objectServers) return null
    return memberOf(session, list.projects, list.teamMembers ?: return null)
}

fun memberOf(session: Session, projects: List<Project>, members: List<AgentMember>): AgentMember? {
    session.agentMemberId?.let { id -> return members.firstOrNull { it.id == id } }
    val project = projects.firstOrNull { it.id == session.projectId } ?: return null
    if (!project.isAssistant) return null
    project.agentMemberId?.let { id -> return members.firstOrNull { it.id == id } }
    return members.firstOrNull { it.scope.kind != "project" && it.projectId == project.id }
}

/** The member that called this conversation into being (`origin.kind == "call"`), when the caller is one. */
fun callerMember(session: Session, sessions: List<Session>, projects: List<Project>, members: List<AgentMember>): AgentMember? {
    val callerId = session.callOriginSessionId ?: return null
    val caller = sessions.firstOrNull { it.id == callerId } ?: return null
    return memberOf(caller, projects, members)
}
