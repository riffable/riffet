package riffet.ui.state

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import riffet.contracts.NativeInteraction
import riffet.contracts.NativeInteractionAction
import riffet.contracts.NativeInteractionKind
import riffet.contracts.NativeInteractionOption
import riffet.contracts.NativeStatus
import riffet.contracts.NativeStatusPhase
import riffet.contracts.Session
import riffet.contracts.SessionKind
import riffet.contracts.SessionOrigin
import riffet.contracts.SessionState

class SessionActivityTest {

    @Test
    fun `called sessions stay on their caller's server as list ownership changes`() = runTest {
        val caller = session("caller", SessionState.IDLE)
        val origin = SessionOrigin("call", sessionId = caller.id)
        val running = session("running", SessionState.RUNNING).copy(origin = origin)
        val waiting = session("waiting", SessionState.WAITING).copy(origin = origin)
        val archived = session("archived", SessionState.IDLE, archived = true).copy(origin = origin)
        val peerCall = waiting.copy(id = "peer-call")
        val list = SessionListState(
            sessions = listOf(caller, running, peerCall, archived, waiting),
            objectServers = mapOf(peerCall.id to "peer"),
        )

        val (local, linked) = flowOf(list, list.copy(objectServers = list.objectServers + (caller.id to "peer")))
            .presentations().toList()

        assertEquals(listOf(waiting, running), local.calledSessionsOf(caller.id))
        assertEquals(listOf(peerCall), linked.calledSessionsOf(caller.id))
    }

    @Test
    fun `prepared task list publishes waits and failures through the scroll hold`() = runTest {
        val active = session("active", SessionState.IDLE)
        val other = session("other", SessionState.RUNNING)
        val starting = active.copy(state = SessionState.STARTING)
        val running = active.copy(state = SessionState.RUNNING)
        val waiting = active.copy(state = SessionState.WAITING)
        val reworded = waiting.copy(title = "A new title")
        val failed = active.copy(state = SessionState.FAILED)
        val failureWithDetails = failed.copy(error = "Something failed")
        val interrupted = active.copy(state = SessionState.INTERRUPTED)
        val initial = SessionListState(sessions = listOf(active, other), loaded = true)
        val renamed = initial.copy(sessions = listOf(active.copy(title = "Renamed"), other), localListRevision = 1L)
        val snapshots = flowOf(
            initial,
            initial.copy(sessions = listOf(starting, other)),
            initial.copy(sessions = listOf(running, other)),
            initial.copy(sessions = listOf(waiting, other)),
            initial.copy(sessions = listOf(other, reworded)),
            initial.copy(sessions = listOf(running, other)),
            initial.copy(sessions = listOf(failed, other)),
            initial.copy(sessions = listOf(failureWithDetails, other)),
            initial.copy(sessions = listOf(interrupted, other)),
            initial,
            renamed,
        ).presentations().toList()

        assertEquals(
            listOf(false, false, true, false, true, true, true, true, true, true),
            snapshots.zipWithNext { previous, next -> previous.mustPublish(next) },
        )
        assertSame(reworded, snapshots[4].sessionById(active.id))
        assertEquals(setOf(active.id), snapshots[4].waitingSessionIds)
        assertTrue(snapshots[5].waitingSessionIds.isEmpty())
    }

    @Test
    fun `live wait clears after an answer even with a waiting list summary`() {
        val waiting = session("waiting", SessionState.WAITING)
        val snapshot = StoreState(sessionId = waiting.id, selected = waiting)
        assertTrue(snapshot.toInteractionState().waiting)

        val question = interaction(NativeInteractionKind.QUESTION)
        val asking = snapshot.copy(interaction = question, status = NativeStatus(NativeStatusPhase.BUSY))
        assertSame(question, asking.toInteractionState().interaction)
        assertTrue(asking.toInteractionState().waiting)

        val answered = asking.copy(interaction = null)
        assertEquals(SessionInteractionState(waiting.id, null, NativeStatusPhase.BUSY, false), answered.toInteractionState())
        assertFalse(answered.copy(status = NativeStatus(NativeStatusPhase.IDLE)).toInteractionState().waiting)
        assertTrue(answered.copy(status = NativeStatus(NativeStatusPhase.ATTENTION)).toInteractionState().waiting)
    }

    @Test
    fun `only a move into a state the reader acts on is reported`() {
        val previous = mapOf(
            "done" to SessionState.RUNNING,
            "asks" to SessionState.RUNNING,
            "broke" to SessionState.RUNNING,
            "stopped" to SessionState.CANCELLING,
            "answered" to SessionState.WAITING,
            "resumed" to SessionState.WAITING,
            "still" to SessionState.RUNNING,
            "archived" to SessionState.RUNNING,
            "idleAgain" to SessionState.IDLE,
        )
        val incoming = listOf(
            session("done", SessionState.IDLE),
            session("asks", SessionState.WAITING),
            session("broke", SessionState.FAILED),
            session("stopped", SessionState.INTERRUPTED),
            session("answered", SessionState.IDLE),
            session("resumed", SessionState.RUNNING),
            session("still", SessionState.RUNNING),
            session("archived", SessionState.IDLE, archived = true),
            session("idleAgain", SessionState.INTERRUPTED),
            session("new", SessionState.WAITING),
        )
        val alerts = sessionAlerts(previous, incoming).associate { it.session.id to it.kind }
        assertEquals(
            mapOf(
                "done" to SessionAlertKind.FINISHED,
                "asks" to SessionAlertKind.WAITING,
                "broke" to SessionAlertKind.FAILED,
                "stopped" to SessionAlertKind.INTERRUPTED,
                "answered" to SessionAlertKind.FINISHED,
            ),
            alerts,
        )
    }

    @Test
    fun `a dialog becomes buttons only when buttons can answer it`() {
        val permission = interaction(
            NativeInteractionKind.PERMISSION,
            actions = listOf(NativeInteractionAction("allow", "允许"), NativeInteractionAction("deny", "拒绝")),
        )
        assertEquals(
            listOf(InteractionChoice("允许", "allow"), InteractionChoice("拒绝", "deny")),
            interactionChoices(permission),
        )
        assertTrue(interactionChoices(permission.copy(actions = permission.actions + NativeInteractionAction(
            "remember", "Allow and remember command prefix: pnpm test",
            shortLabel = "Allow and remember", detail = "Command prefix: pnpm test",
        ))).isEmpty(), "a grant with a separate scope must be reviewed in the card")

        val question = interaction(
            NativeInteractionKind.QUESTION,
            options = listOf(NativeInteractionOption("a", "方案 A", false), NativeInteractionOption("b", "方案 B", false)),
            actions = listOf(NativeInteractionAction("answer", "提交")),
        )
        assertEquals(
            listOf(InteractionChoice("方案 A", "answer", listOf("a")), InteractionChoice("方案 B", "answer", listOf("b"))),
            interactionChoices(question),
        )

        assertTrue(interactionChoices(question.copy(multiple = true)).isEmpty(), "a multi-select needs the card")
        val crowded = question.copy(options = (1..4).map { NativeInteractionOption("o$it", "选项 $it", false) })
        assertTrue(interactionChoices(crowded).isEmpty(), "a choice that does not fit is not offered in part")
        assertTrue(interactionChoices(question.copy(actions = emptyList())).isEmpty())

        // A protocol question submits with `submit`, and a plan review is one option per button: a
        // bare "Submit" button would answer with an empty selection.
        val protocolQuestion = interaction(
            NativeInteractionKind.QUESTION,
            options = listOf(NativeInteractionOption("a", "方案 A", false), NativeInteractionOption("b", "方案 B", false)),
            actions = listOf(NativeInteractionAction("submit", "Submit", "primary"), NativeInteractionAction("cancel", "Cancel", "danger")),
        )
        assertEquals(
            listOf(InteractionChoice("方案 A", "submit", listOf("a")), InteractionChoice("方案 B", "submit", listOf("b"))),
            interactionChoices(protocolQuestion),
        )

        val planReview = interaction(
            NativeInteractionKind.PLAN,
            options = listOf(NativeInteractionOption("option:0", "Approve", false), NativeInteractionOption("option:1", "Keep planning", false)),
            actions = listOf(NativeInteractionAction("submit", "Submit", "primary"), NativeInteractionAction("cancel", "Cancel", "danger")),
        )
        assertEquals(
            listOf(
                InteractionChoice("Approve", "submit", listOf("option:0")),
                InteractionChoice("Keep planning", "submit", listOf("option:1")),
            ),
            interactionChoices(planReview),
        )

        // Free text has no button that could carry it.
        val freeText = protocolQuestion.copy(allowOther = true, options = emptyList())
        assertTrue(interactionChoices(freeText).isEmpty(), "a free-text question needs the card")
    }

    private fun session(id: String, state: SessionState, archived: Boolean = false) = Session(
        id = id,
        projectId = "p",
        kind = SessionKind.NATIVE,
        title = id,
        tags = emptyList(),
        state = state,
        mode = "agent",
        archivedAt = if (archived) "2024-01-02T00:00:00.000Z" else null,
        createdAt = "2024-01-01T00:00:00.000Z",
        updatedAt = "2024-01-01T00:00:00.000Z",
    )

    private fun interaction(
        kind: NativeInteractionKind,
        options: List<NativeInteractionOption> = emptyList(),
        actions: List<NativeInteractionAction> = emptyList(),
    ) = NativeInteraction(id = "i", revision = "r", kind = kind, title = "?", options = options, actions = actions)
}
