package riffet.shared

import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import riffet.contracts.AgentMember
import riffet.contracts.AgentMemberScope
import riffet.contracts.AgentMemberTarget
import riffet.contracts.RiffetJson
import riffet.contracts.Project
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionOrigin
import riffet.contracts.SessionState
import riffet.ui.sessionlist.canToggleCallListed
import riffet.ui.sessionlist.unlistedSessionIds
import riffet.ui.state.SessionListState

class TeamTest {
    private val time = "2026-12-01T00:00:00.000Z"
    private val assistantProject = Project("assistant", "Assistant", "/assistant", createdAt = time, updatedAt = time, system = "assistant")
    private val member = AgentMember(
        id = "member-a", name = "Assistant", scope = AgentMemberScope("personal"),
        projectId = assistantProject.id, createdAt = time, updatedAt = time,
    )

    @Test fun teamOrderWritesOnlyTheSharedSetting() = runTest {
        val order = moveTeamMemberToTop(listOf("archived", "first", "second"), listOf("first", "second"), "second")
        val http = HttpClient(MockEngine { request ->
            assertEquals(HttpMethod.Patch, request.method)
            assertEquals("entry", request.url.host)
            assertEquals("/api/settings", request.url.encodedPath)
            val json = RiffetJson.instance
            val patch = json.parseToJsonElement("""{"teamMemberOrder":["second","first","archived"]}""")
            assertEquals(patch, json.parseToJsonElement((request.body as TextContent).text))
            respond(patch.toString())
        }) { installRiffetClient() }
        try {
            assertEquals(listOf("second", "first", "archived"), RiffetApi(http, "http://entry").setTeamMemberOrder(order).teamMemberOrder)
        } finally { http.close() }
    }

    @Test fun memberRunsReadRecentReportsFromTheEntryServer() = runTest {
        val http = HttpClient(MockEngine { request ->
            assertEquals(HttpMethod.Get, request.method)
            assertEquals("entry", request.url.host)
            assertEquals("/api/team/members/member%20a/runs", request.url.encodedPath)
            assertEquals("20", request.url.parameters["limit"])
            respond("""
                {"runs":[
                    {"id":"run-a","job":"delegation","state":"done","outcome":"ask","title":"Review",
                     "text":"Please review","sessionId":"run-session","createdAt":"$time"},
                    {"id":"run-b","job":"delegation","state":"queued","title":"Watch","createdAt":"$time"}
                ]}
            """.trimIndent())
        }) { installRiffetClient() }
        try {
            val (report, queued) = RiffetApi(http, "http://entry").teamMemberRuns("member a")
            assertEquals("ask", report.outcome)
            assertEquals("Please review", report.text)
            assertEquals("run-session", report.sessionId)
            assertNull(queued.outcome)
        } finally { http.close() }
    }

    @Test fun memberPatchOmitsUntouchedSettingsAndExplicitlyClearsAnOldModel() = runTest {
        val target = AgentMemberTarget("claude", "personal", "old", "default")
        val original = member.copy(target = target, description = "old", toolGroups = listOf("device:one"))
        val http = HttpClient(MockEngine { request ->
            assertEquals(HttpMethod.Patch, request.method)
            assertEquals("/api/team/members/member-a", request.url.encodedPath)
            val json = RiffetJson.instance
            assertEquals(json.parseToJsonElement(
                """{"description":"","target":{"model":null},"capabilities":{"delegations":true},"toolGroups":[]}"""
            ), json.parseToJsonElement((request.body as TextContent).text))
            respond(json.encodeToString(AgentMember.serializer(), member.copy(name = "Renamed elsewhere")))
        }) { installRiffetClient() }
        try {
            val saved = RiffetApi(http, "http://entry").updateTeamMember(
                original, original.name, "", null, original.scope, target.copy(model = null),
                original.capabilities.copy(delegations = true), "edits", true, 0, emptyList(),
            )
            assertEquals("Renamed elsewhere", saved.name)
        } finally { http.close() }
    }

    @Test fun forgettingOneNoteAndClearingTheSharedProfileUseSeparateResources() = runTest {
        val http = HttpClient(MockEngine { request ->
            when (request.method) {
                HttpMethod.Delete -> {
                    assertEquals("/api/team/members/member-a/memory/one%20%23two.md", request.url.encodedPath)
                    respond("", HttpStatusCode.NoContent)
                }
                HttpMethod.Put -> {
                    assertEquals("/api/team/user-profile", request.url.encodedPath)
                    assertEquals("""{"text":""}""", (request.body as TextContent).text)
                    respond("""{"text":"","maxChars":1000}""")
                }
                else -> error("Unexpected request")
            }
        }) { installRiffetClient() }
        try {
            val api = RiffetApi(http, "http://entry")
            api.forgetTeamMemberMemory(member.id, "one #two.md")
            assertEquals("", api.saveTeamUserProfile("").text)
        } finally { http.close() }
    }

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
    fun `a flow step without a caller stays visible when open or explicitly listed`() {
        val step = session("step").copy(origin = SessionOrigin("call", groupId = "flow"))
        val list = SessionListState(sessions = listOf(step))

        assertTrue(canToggleCallListed(step, list))
        assertEquals(setOf(step.id), unlistedSessionIds(list.sessions))
        assertEquals(emptySet(), unlistedSessionIds(list.sessions, openSessionId = step.id))
        assertEquals(emptySet(), unlistedSessionIds(listOf(step.copy(listed = true))))
    }

    @Test
    fun `an open waiting call from an archived member conversation counts under Team`() {
        val ownedProject = assistantProject.copy(id = "owned-assistant", agentMemberId = member.id)
        val caller = session("caller").copy(projectId = ownedProject.id, archivedAt = time)
        val running = session("running", SessionState.RUNNING).copy(agentMemberId = member.id)
        val waiting = call("waiting", caller).copy(state = SessionState.WAITING)
        val archivedCall = waiting.copy(id = "archived", archivedAt = time)
        val ordinary = session("ordinary", SessionState.WAITING)
        val discussion = session("discussion", SessionState.WAITING).copy(origin = SessionOrigin("discussion"))
        val projects = listOf(assistantProject, ownedProject)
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

        val local = session("entry").copy(agentMemberId = member.id)
        val remote = local.copy(id = "remote", state = SessionState.WAITING)
        val list = riffet.ui.state.SessionListState(
            sessions = listOf(remote, local), teamMembers = members, objectServers = mapOf(remote.id to "peer"),
        )
        assertEquals(listOf(local), memberSessions(member, list))
        assertEquals(local, memberRowState(member, list).session)
        assertEquals(null, memberOf(remote, list))
    }

    @Test
    fun `sortTeamMembers orders neutrally by pinned then createdAt and memberOf does not fall back to default`() {
        val earliest = member.copy(id = "early", createdAt = "2026-11-01T00:00:00.000Z")
        val defaultNamed = member.copy(id = "default", createdAt = "2026-12-02T00:00:00.000Z")
        val pinnedLate = member.copy(id = "pinned", pinned = true, createdAt = "2026-12-05T00:00:00.000Z")
        val archived = member.copy(id = "archived", archivedAt = time, createdAt = "2026-10-01T00:00:00.000Z")

        assertEquals(listOf("pinned", "early", "default"), sortTeamMembers(listOf(defaultNamed, earliest, pinnedLate, archived)).map { it.id })

        val orphanProject = assistantProject.copy(id = "orphan-assistant")
        val orphanSession = session("orphan").copy(projectId = orphanProject.id)
        assertNull(memberOf(orphanSession, listOf(assistantProject, orphanProject), listOf(defaultNamed, earliest)))
        val explicitSession = orphanSession.copy(agentMemberId = earliest.id)
        assertEquals(earliest, memberOf(explicitSession, listOf(assistantProject, orphanProject), listOf(defaultNamed, earliest)))
    }

    private fun call(id: String, caller: Session) = session(id).copy(origin = SessionOrigin("call", sessionId = caller.id))

    private fun session(id: String, state: SessionState = SessionState.IDLE) = Session(
        id = id, projectId = "work", kind = SessionKind.NATIVE, title = id, tags = emptyList(),
        state = state, mode = "agent", createdAt = time, updatedAt = time,
    )
}
