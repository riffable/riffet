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

    private fun session(id: String) = Session(
        id = id, projectId = "p", kind = SessionKind.NATIVE, title = id, tags = emptyList(),
        state = SessionState.IDLE, mode = "agent", createdAt = "", updatedAt = "",
    )
}
