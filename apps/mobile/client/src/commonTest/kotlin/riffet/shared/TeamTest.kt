package riffet.shared

import kotlin.test.Test
import kotlin.test.assertEquals
import riffet.contracts.AgentMember
import riffet.contracts.AgentMemberScope
import riffet.contracts.DEFAULT_AGENT_MEMBER_ID
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionOrigin
import riffet.contracts.SessionState
import riffet.ui.sessionlist.unlistedSessionIds

class TeamTest {
    private val time = "2026-12-01T00:00:00.000Z"
    private val assistantProject = Project("assistant", "Assistant", "/assistant", createdAt = time, updatedAt = time, system = "assistant")
    private val member = AgentMember(
        id = DEFAULT_AGENT_MEMBER_ID, name = "Assistant", scope = AgentMemberScope("personal"),
        sessionMode = "continuous", projectId = assistantProject.id, createdAt = time, updatedAt = time,
    )

    @Test
    fun `member calls stay out of the main list and ordinary calls require listed or pinned while caller is live`() {
        val memberCaller = session("member-caller").copy(agentMemberId = member.id)
        val legacyCaller = session("legacy-caller").copy(projectId = assistantProject.id, archivedAt = time)
        val ordinaryCaller = session("ordinary-caller")
        val memberCall = call("member-call", memberCaller)
        val legacyCall = call("legacy-call", legacyCaller)
        val ordinaryCall = call("ordinary-call", ordinaryCaller)
        val listedCall = call("listed-call", ordinaryCaller).copy(listed = true)
        val pinnedCall = call("pinned-call", ordinaryCaller).copy(pinnedAt = time)
        val sessions = listOf(memberCaller, legacyCaller, ordinaryCaller, memberCall, legacyCall, ordinaryCall, listedCall, pinnedCall)

        assertEquals(setOf(memberCall.id, legacyCall.id, ordinaryCall.id), unlistedSessionIds(sessions, memberCall.id, listOf(assistantProject)))
        assertEquals(setOf(memberCall.id, legacyCall.id, ordinaryCall.id), unlistedSessionIds(sessions, ordinaryCall.id, listOf(assistantProject)))
    }

    @Test
    fun `an open waiting call from an archived member conversation counts under Team`() {
        val legacyProject = assistantProject.copy(id = "legacy-assistant")
        val caller = session("caller").copy(projectId = legacyProject.id, archivedAt = time)
        val running = session("running", SessionState.RUNNING).copy(agentMemberId = member.id)
        val waiting = call("waiting", caller).copy(state = SessionState.WAITING)
        val archivedCall = waiting.copy(id = "archived", archivedAt = time)
        val ordinary = session("ordinary", SessionState.WAITING)
        val discussion = session("discussion", SessionState.WAITING).copy(origin = SessionOrigin("discussion"))
        val projects = listOf(assistantProject, legacyProject)
        val sessions = listOf(caller, running, waiting, archivedCall, ordinary, discussion)

        assertEquals(MemberRowState(waiting, MemberRowMark.WAITING), memberRowState(member, projects, sessions))
        assertEquals(WaitingCounts(tasks = 1, team = 1), waitingCounts(sessions, projects, team = true))

        val afterApproval = sessions.map { if (it == waiting) it.copy(state = SessionState.IDLE, seenActivityAt = "2026-11-30T00:00:00.000Z") else it }
        assertEquals(MemberRowState(running, MemberRowMark.RUNNING), memberRowState(member, projects, afterApproval))
        assertEquals(MemberRowState(null, MemberRowMark.NONE), memberRowState(member, projects, afterApproval - running))
        assertEquals(WaitingCounts(tasks = 1, team = 0), waitingCounts(afterApproval, projects, team = true))
    }

    @Test
    fun `waiting calls mark the caller's own member row on the entry server`() {
        val otherProject = assistantProject.copy(id = "other-assistant")
        val otherMember = member.copy(id = "other", projectId = otherProject.id)
        val caller = session("other-caller").copy(projectId = otherProject.id, archivedAt = time)
        val waiting = call("waiting", caller).copy(state = SessionState.WAITING)
        val projects = listOf(assistantProject, otherProject)
        val members = listOf(member, otherMember)
        val sessions = listOf(caller, waiting)

        assertEquals(MemberRowState(null, MemberRowMark.NONE), memberRowState(member, projects, sessions, members))
        assertEquals(MemberRowState(waiting, MemberRowMark.WAITING), memberRowState(otherMember, projects, sessions, members))
        assertEquals(MemberRowState(null, MemberRowMark.NONE), memberRowState(otherMember, projects, sessions, members, mapOf(caller.id to "peer")))
    }

    private fun call(id: String, caller: Session) = session(id).copy(origin = SessionOrigin("call", sessionId = caller.id))

    private fun session(id: String, state: SessionState = SessionState.IDLE) = Session(
        id = id, projectId = "work", kind = SessionKind.NATIVE, title = id, tags = emptyList(),
        state = state, mode = "agent", createdAt = time, updatedAt = time,
    )
}
