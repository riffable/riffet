package riffet.ui.state

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Instant
import riffet.contracts.Project
import riffet.contracts.RiffetNotice
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionQuestion
import riffet.contracts.SessionState
import riffet.contracts.WorkItemSummary
import riffet.shared.PluginApproval
import riffet.ui.plugins.ServerApproval

class InboxStoreTest {
    private val nowMillis = Instant.parse("2026-12-17T03:00:00Z").toEpochMilliseconds()

    private fun project(id: String, name: String, archivedAt: String? = null) = Project(
        id = id,
        name = name,
        cwd = "/tmp/$id",
        archivedAt = archivedAt,
        createdAt = "2026-12-17T00:00:00Z",
        updatedAt = "2026-12-17T00:00:00Z",
    )

    private fun session(
        id: String,
        projectId: String = "p1",
        title: String = id,
        state: SessionState = SessionState.IDLE,
        updatedAt: String = "2026-12-17T01:00:00Z",
        seenAt: String? = "2026-12-17T02:00:00Z",
        archivedAt: String? = null,
        workItemId: String? = null,
        agentId: String? = "claude",
    ) = Session(
        id = id,
        projectId = projectId,
        kind = SessionKind.NATIVE,
        title = title,
        tags = emptyList(),
        state = state,
        mode = "agent",
        archivedAt = archivedAt,
        lastActivityAt = updatedAt,
        seenActivityAt = seenAt,
        workItemId = workItemId,
        agentId = agentId,
        createdAt = "2026-12-17T00:00:00Z",
        updatedAt = updatedAt,
    )

    @Test
    fun aggregatesActionsFailedUnseenRecentDoneAndFiltersStaleBrowserConfirms() {
        val list = SessionListState(
            projects = listOf(project("p1", "riffet"), project("p2", "archived", archivedAt = "2026-12-16T00:00:00Z")),
            sessions = listOf(
                session("s-wait", state = SessionState.WAITING, updatedAt = "2026-12-17T02:00:00Z", workItemId = "w2"),
                session("s-review", state = SessionState.IDLE, updatedAt = "2026-12-17T01:30:00Z", workItemId = "w1"),
                session("s-failed", state = SessionState.FAILED, updatedAt = "2026-12-17T02:30:00Z", seenAt = "2026-12-17T01:00:00Z"),
                session("s-done-recent", state = SessionState.IDLE, updatedAt = "2026-12-17T02:40:00Z", seenAt = "2026-12-17T01:00:00Z"),
                session("s-done-old", state = SessionState.IDLE, updatedAt = "2026-12-01T01:00:00Z", seenAt = "2026-11-30T01:00:00Z"),
                session("s-archived-wait", projectId = "p2", state = SessionState.WAITING),
                session("s-idle", state = SessionState.IDLE, agentId = "codex"),
            ),
            workItems = listOf(
                WorkItemSummary(id = "w1", number = 1, status = "review"),
                WorkItemSummary(id = "w2", number = 2, status = "review"),
            ),
        )
        val inbox = InboxState(
            questions = listOf(
                SessionQuestion(id = "q1", sessionId = "s-idle", text = "Use Redis?", options = listOf("Yes", "No"), at = "2026-12-17T02:01:00Z", senderName = "Architect"),
            ),
            notices = listOf(
                RiffetNotice(id = "n-dup", sessionId = "s-wait", title = "Waiting", body = "Waiting on s-wait", createdAt = "2026-12-17T02:00:00Z", key = "call-waiting:s-wait", kind = "waiting"),
                RiffetNotice(id = "n-unread", sessionId = "s-idle", title = "Disk cleaned", body = "Freed 18 GB", createdAt = "2026-12-17T02:05:00Z", senderName = "Steward"),
                RiffetNotice(id = "n-read", sessionId = "s-idle", title = "Old notice", body = "Already read", createdAt = "2026-12-17T01:00:00Z", readAt = "2026-12-17T01:10:00Z"),
                // Ephemeral read Browser confirm > 15m old -> filtered out
                RiffetNotice(id = "n-browser-stale", sessionId = "s-idle", title = "Browser", body = "The agent wants to send", createdAt = "2026-12-17T01:00:00Z", readAt = "2026-12-17T01:05:00Z"),
            ),
            loaded = true,
        )
        val approvals = listOf(
            ServerApproval("", PluginApproval(id = "a-later", title = "Later", pluginId = "feishu", pluginName = "Feishu", expiresAt = "2026-12-17T04:00:00Z", createdAt = "2026-12-17T02:30:00Z")),
            ServerApproval("peer1", PluginApproval(id = "a-soon", title = "Soon", pluginId = "feishu", pluginName = "Feishu", expiresAt = "2026-12-17T03:10:00Z", createdAt = "2026-12-17T01:00:00Z")),
        )

        val pending = buildInboxSnapshot(list, inbox, approvals, InboxFilter.PENDING, nowMillis = nowMillis)
        assertEquals(5, pending.actionCount)
        assertEquals(1, pending.unreadNoticeCount)
        assertEquals(2, pending.unseenSessionCount)
        assertEquals(8, pending.pendingCount)
        assertTrue(pending.hasAllItems)
        assertEquals(
            listOf("approval:peer1/feishu/a-soon", "approval:/feishu/a-later", "question:q1", "waiting:s-wait", "review:s-review"),
            pending.actionItems.map { it.key },
        )
        assertEquals(
            listOf("failed:s-failed", "notice:n-unread", "done:s-done-recent"),
            pending.updateItems.map { it.key },
        )
        assertEquals(4, pending.preview(4).size)
        assertFalse(pending.isEmpty)

        val all = buildInboxSnapshot(list, inbox, approvals, InboxFilter.ALL, nowMillis = nowMillis)
        assertEquals(
            listOf("failed:s-failed", "notice:n-unread", "done:s-done-recent", "done:s-done-old", "notice:n-read"),
            all.updateItems.map { it.key },
        )
    }

    @Test
    fun filtersBySearchQueryWhilePreservingTotalCounts() {
        val list = SessionListState(
            projects = listOf(project("p1", "riffet")),
            sessions = listOf(session("s1", title = "Fix build", state = SessionState.WAITING)),
        )
        val inbox = InboxState(
            notices = listOf(RiffetNotice(id = "n1", sessionId = "s1", title = "Deploy done", body = "All green", createdAt = "2026-12-17T02:00:00Z")),
            loaded = true,
        )
        val filtered = buildInboxSnapshot(list, inbox, emptyList(), InboxFilter.PENDING, query = "deploy", nowMillis = nowMillis)
        assertTrue(filtered.actionItems.isEmpty())
        assertEquals(listOf("notice:n1"), filtered.updateItems.map { it.key })
        assertEquals(2, filtered.pendingCount)
    }

    @Test
    fun hasAllItemsIgnoresStaleBrowserConfirmsAndTracksOldUnseenDoneSessions() {
        val staleOnly = buildInboxSnapshot(
            list = SessionListState(projects = listOf(project("p1", "riffet"))),
            inbox = InboxState(
                notices = listOf(
                    RiffetNotice(id = "n-b", sessionId = "s1", title = "Browser", body = "The agent wants to click", createdAt = "2026-12-17T01:00:00Z", readAt = "2026-12-17T01:02:00Z"),
                ),
                loaded = true,
            ),
            approvals = emptyList(),
            filter = InboxFilter.PENDING,
            nowMillis = nowMillis,
        )
        assertFalse(staleOnly.hasAllItems)

        val oldDoneOnly = buildInboxSnapshot(
            list = SessionListState(
                projects = listOf(project("p1", "riffet")),
                sessions = listOf(session("s-old", state = SessionState.IDLE, updatedAt = "2026-12-01T01:00:00Z", seenAt = "2026-11-30T01:00:00Z")),
            ),
            inbox = InboxState(loaded = true),
            approvals = emptyList(),
            filter = InboxFilter.PENDING,
            nowMillis = nowMillis,
        )
        assertTrue(oldDoneOnly.isEmpty)
        assertTrue(oldDoneOnly.hasAllItems)
    }
}
