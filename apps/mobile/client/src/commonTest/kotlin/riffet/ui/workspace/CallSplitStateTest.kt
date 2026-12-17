package riffet.ui.workspace

import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionOrigin
import riffet.contracts.SessionState
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CallSplitStateTest {
    private fun session(
        id: String,
        origin: SessionOrigin? = null,
        archivedAt: String? = null,
        memberId: String? = null,
    ) = Session(
        id = id,
        projectId = "p1",
        kind = SessionKind.NATIVE,
        title = id,
        state = SessionState.IDLE,
        tags = emptyList(),
        mode = "default",
        origin = origin,
        archivedAt = archivedAt,
        agentMemberId = memberId,
        createdAt = "2026-12-18T00:00:00Z",
        updatedAt = "2026-12-18T00:00:00Z",
    )

    @Test
    fun `call split suspends on switching away, restores on returning to caller, and forgets on manual close`() {
        var splits = emptyList<CallSplitEntry>()
        splits = rememberCallSplit(splits, "caller-1", "callee-1")
        assertEquals("callee-1", activeCallSplit(splits)?.calleeId)

        // Switching to another unrelated session suspends the active split.
        splits = suspendCallSplit(splits, "other-session")
        assertNull(activeCallSplit(splits))
        assertEquals(1, splits.size)
        assertFalse(splits[0].active)

        // Returning to the caller restores the last viewed call automatically.
        splits = restoreCallSplit(splits, "caller-1", setOf("callee-1"))
        assertEquals("callee-1", activeCallSplit(splits)?.calleeId)
        assertTrue(splits[0].active)

        // Manually closing removes the entry so returning later does not auto-reopen.
        splits = closeCallSplit(splits, callerId = "caller-1", calleeId = "callee-1")
        assertNull(activeCallSplit(splits))
        splits = restoreCallSplit(splits, "caller-1", setOf("callee-1"))
        assertNull(activeCallSplit(splits))
    }

    @Test
    fun `canOpenInCallSplit rejects archived and standing member sessions`() {
        val child = session("c1", origin = SessionOrigin(kind = "call", sessionId = "caller-1"))
        val memberChild = session("c2", origin = SessionOrigin(kind = "call", sessionId = "caller-1"), memberId = "arch")
        val archivedChild = session("c3", origin = SessionOrigin(kind = "call", sessionId = "caller-1"), archivedAt = "2026-12-18T01:00:00Z")
        assertTrue(canOpenInCallSplit(child, "caller-1"))
        assertFalse(canOpenInCallSplit(memberChild, "caller-1"))
        assertFalse(canOpenInCallSplit(archivedChild, "caller-1"))
        assertFalse(canOpenInCallSplit(child, "caller-2"))
    }
}
