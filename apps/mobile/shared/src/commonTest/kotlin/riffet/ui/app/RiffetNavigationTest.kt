package riffet.ui.app

import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RiffetNavigationTest {
    @Test
    fun backFromCallUsesTheCallerOnlyForTheVisitOpenedFromDetails() {
        val navigation = RiffetNavigation()
        val caller = session("caller")
        val called = session("called")
        val nested = session("nested")
        val refreshed = caller.copy(title = "Updated caller")
        val sessions = listOf(refreshed, called).associateBy { it.id }
        val findSession = sessions::get

        navigation.open(caller)
        navigation.detailsOpen = true
        assertTrue(navigation.openCall(caller.id, called))
        assertEquals(called, navigation.session)
        assertFalse(navigation.detailsOpen)
        navigation.detailsOpen = true
        assertTrue(navigation.openCall(called.id, nested))
        assertEquals(called, navigation.backFromSession(null, findSession))
        assertEquals(refreshed, navigation.backFromSession(null, findSession))
        assertEquals(refreshed, navigation.session)

        navigation.detailsOpen = true
        assertTrue(navigation.openCall(caller.id, called))
        navigation.open(called)
        assertNull(navigation.backFromSession(null, findSession))
        assertNull(navigation.session)
    }

    @Test
    fun backFromCallRevealsTheTeamTabCallerWhenItIsStillTheCurrentTopic() {
        val navigation = RiffetNavigation()
        val caller = session("member-topic")
        navigation.tab = HomeTab.ASSISTANT
        navigation.detailsOpen = true
        assertTrue(navigation.openCall(caller.id, session("called")))

        assertNull(navigation.backFromSession(caller.id) { caller })
        assertNull(navigation.session)
        assertEquals(HomeTab.ASSISTANT, navigation.tab)
    }

    @Test
    fun revokedLinksCannotDismissPairingOrReplayAfterRepair() {
        val navigation = RiffetNavigation()
        navigation.requestPairing()
        val claim = navigation.reserveLaunch()
        if (claim(true)) navigation.requestStart("revoked")
        assertTrue(navigation.pairingRequested)
        assertNull(navigation.requested)
        assertFalse(claim(false))

        val folder = navigation.requestFavorite()
        navigation.requestPairing()
        assertFalse(navigation.finishFavorite(folder))
    }

    @Test
    fun onlyTheLatestLaunchCanFinishRestoring() {
        val navigation = RiffetNavigation()
        val first = navigation.reserveLaunch()
        val next = navigation.reserveLaunch()
        navigation.tab = HomeTab.NEW_SESSION // default tab restoration
        assertTrue(next(false))
        navigation.request("target")
        assertFalse(first(false))
        assertFalse(next(false))
        assertEquals("target", assertIs<SessionRequest>(navigation.requested).sessionId)

        val replaced = navigation.reserveLaunch()
        navigation.resetForServer()
        assertFalse(replaced(false))
        assertNull(navigation.requested)
    }

    @Test
    fun approvalAndPairingTakePriorityOverUnresolvedLinks() {
        val navigation = RiffetNavigation()
        navigation.request("missing")
        navigation.openApproval("", "plugin", "approval")
        assertNull(navigation.requested)
        navigation.requestStart("draft")
        navigation.requestPairing()
        assertNull(navigation.requested)
        val pending = navigation.reserveLaunch()
        navigation.openApproval("", "plugin", "later")
        assertFalse(pending(false))
    }

    @Test
    fun aLinkSupersedesBothAnUnresolvedSessionAndAnEarlierPrompt() {
        val navigation = RiffetNavigation()
        navigation.request("pending")
        val first = navigation.requested
        navigation.requestStart("draft")
        assertEquals("draft", assertIs<StartRequest>(navigation.requested).text)
        navigation.request("pending")
        assertEquals("pending", assertIs<SessionRequest>(navigation.requested).sessionId)
        assertNotSame(first, navigation.requested)

        navigation.openStart()
        assertNull(navigation.requested)
    }

    @Test
    fun onlyTheLatestFavoriteCanNavigateOnce() {
        val navigation = RiffetNavigation()
        val first = navigation.requestFavorite()
        val latest = navigation.requestFavorite()
        assertFalse(navigation.finishFavorite(first))
        assertTrue(navigation.finishFavorite(latest))
        assertFalse(navigation.finishFavorite(latest))

        val pending = navigation.requestFavorite()
        navigation.requestStart("draft")
        assertFalse(navigation.finishFavorite(pending))
        assertEquals("draft", assertIs<StartRequest>(navigation.requested).text)
    }

    @Test
    fun lateDirectoryResultsCannotLeaveAReplacementVisit() {
        val navigation = RiffetNavigation()
        val session = session("s")
        navigation.open(session)
        val previous = navigation.requestFavorite()
        navigation.close()
        navigation.open(session)
        assertFalse(navigation.finishFavorite(previous))

        val page = navigation.requestFavorite()
        navigation.statsOpen = true
        assertFalse(navigation.finishFavorite(page))
        val server = navigation.requestFavorite()
        navigation.resetForServer()
        assertFalse(navigation.finishFavorite(server))
    }

    @Test
    fun panelsCarryTheirTargetProjectAndSessionEvenWhenNoOverlaySessionIsOpen() {
        val navigation = RiffetNavigation()
        val memberSession = session("member-topic", projectId = "member-project")
        navigation.tab = HomeTab.ASSISTANT
        assertNull(navigation.session)

        navigation.openFiles(memberSession, "files/summary-v1-timeline.png")
        val pngPage = assertIs<RiffetPage.Panel>(navigation.pages.current)
        assertEquals(ProjectPanel.FILES, pngPage.panel)
        assertEquals("member-project", pngPage.projectId)
        assertEquals("member-topic", pngPage.sessionId)
        assertEquals(FileTarget("files/summary-v1-timeline.png", null), pngPage.file)

        // Repeated tap on the same target does not push a duplicate panel.
        val depth = navigation.pages.entries.size
        navigation.openFiles(memberSession, "files/summary-v1-timeline.png")
        assertEquals(depth, navigation.pages.entries.size)

        // Opening Git then jumping to a file keeps both routes with the same project/session context.
        navigation.pages.pop()
        navigation.openGit(memberSession)
        val gitPage = assertIs<RiffetPage.Panel>(navigation.pages.current)
        assertEquals(ProjectPanel.GIT, gitPage.panel)
        assertEquals("member-project", gitPage.projectId)
        assertEquals("member-topic", gitPage.sessionId)

        navigation.openPanel(ProjectPanel.FILES, gitPage.projectId, gitPage.sessionId, FileTarget("files/summary-v1-timeline.html", null))
        val htmlPage = assertIs<RiffetPage.Panel>(navigation.pages.current)
        assertEquals(ProjectPanel.FILES, htmlPage.panel)
        assertEquals("member-project", htmlPage.projectId)
        assertEquals("member-topic", htmlPage.sessionId)
        assertEquals(FileTarget("files/summary-v1-timeline.html", null), htmlPage.file)
    }

    @Test
    fun inboxPushesOverWorkbenchAndSettingsStaysFourthTab() {
        val navigation = RiffetNavigation()
        assertEquals(HomeTab.SETTINGS, homeTab("settings"))
        assertEquals(HomeTab.NEW_SESSION, homeTab("unknown"))

        navigation.inboxOpen = true
        assertTrue(navigation.inboxOpen)
        assertEquals(RiffetPage.Inbox, navigation.pages.current)
        assertTrue(navigation.viewingApprovals)

        assertTrue(navigation.backFromOverlay())
        assertFalse(navigation.inboxOpen)
        assertFalse(navigation.viewingApprovals)

        // Opening a conversation from Inbox pushes InboxSession directly over Inbox so Back reveals Inbox with zero flash.
        navigation.inboxOpen = true
        navigation.openInboxSession("s1")
        assertEquals(RiffetPage.InboxSession("s1"), navigation.pages.current)
        assertTrue(navigation.inboxOpen)
        assertTrue(navigation.backFromOverlay())
        assertEquals(RiffetPage.Inbox, navigation.pages.current)
        assertTrue(navigation.inboxOpen)

        // Regular open does NOT jump to Inbox on Back.
        val s1 = session("s1")
        navigation.inboxOpen = false
        navigation.open(s1)
        assertNull(navigation.backFromSession(null) { null })
        assertFalse(navigation.inboxOpen)
    }

    @Test
    fun drillDownFromTranscriptPushesTrueStackWithCycleDedupAndDeletionPruning() {
        val navigation = RiffetNavigation()
        val a = session("a")
        val b = session("b")
        val c = session("c")
        val sessions = listOf(a, b, c).associateBy { it.id }

        // Open A from list, then tap AgentCallCard inside transcript (detailsOpen == false) -> B -> C.
        navigation.open(a)
        assertFalse(navigation.detailsOpen)
        assertTrue(navigation.pushSession(a.id, b))
        assertTrue(navigation.pushSession(b.id, c))
        assertEquals(listOf("a", "b", "c"), navigation.sessionStack.map { it.id })

        // Jumping back to A deduplicates the cycle by popping B and C instead of stacking [a, b, c, a].
        assertTrue(navigation.pushSession(c.id, a))
        assertEquals(listOf("a"), navigation.sessionStack.map { it.id })

        // Re-drill A -> B -> C and prune buried B: top stays C, back lands directly on A.
        assertTrue(navigation.pushSession(a.id, b))
        assertTrue(navigation.pushSession(b.id, c))
        assertEquals(false to null, navigation.pruneSessions(setOf("b"), sessions::get))
        assertEquals(listOf("a", "c"), navigation.sessionStack.map { it.id })
        assertEquals(a, navigation.backFromSession(null, sessions::get))
        assertEquals(a, navigation.session)

        // Pruning top C exposes B cleanly.
        assertTrue(navigation.pushSession(a.id, b))
        assertTrue(navigation.pushSession(b.id, c))
        assertEquals(true to b, navigation.pruneSessions(setOf("c"), sessions::get))
        assertEquals(b, navigation.session)

        // InboxSession also deduplicates cycles.
        navigation.inboxOpen = true
        navigation.openInboxSession("a")
        navigation.openInboxSession("b")
        navigation.openInboxSession("a")
        assertEquals(RiffetPage.InboxSession("a"), navigation.pages.current)
        assertTrue(navigation.backFromOverlay())
        assertEquals(RiffetPage.Inbox, navigation.pages.current)
    }

    private fun session(id: String, projectId: String = "p") = Session(
        id = id, projectId = projectId, kind = SessionKind.NATIVE, title = id, tags = emptyList(),
        state = SessionState.IDLE, mode = "agent", createdAt = "", updatedAt = "",
    )
}
