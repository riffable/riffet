package riffet.ui.session

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import riffet.contracts.AgentMention
import riffet.contracts.RoomParticipant
import riffet.contracts.RoomSendRequest
import riffet.contracts.RoomSendResponse
import riffet.contracts.RoomSnapshot
import riffet.contracts.RoomStreamEvent
import riffet.contracts.RoomTurn
import riffet.contracts.Session
import riffet.core.TimelineItem
import riffet.shared.AppLog
import riffet.shared.RiffetApi
import riffet.shared.RiffetHttpException
import riffet.shared.cancelRoomTurn
import riffet.shared.sendRoomMessage
import riffet.shared.sessionRoom
import riffet.shared.streamSessionRoom
import riffet.ui.timeline.mergeRoomTurnsIntoTimeline
import riffet.ui.timeline.resolveRoomSendRoute

/**
 * Live room state for one conversation, consuming `RiffetApiRoom` (`sessionRoom`, `sendRoomMessage`,
 * `cancelRoomTurn`, `streamSessionRoom`) and `RoomTimeline.kt` helpers.
 */
@Stable
internal class RoomSessionState(
    private val api: RiffetApi,
    private val sessionId: String,
) {
    var participants by mutableStateOf<List<RoomParticipant>>(emptyList())
        private set
    var turns by mutableStateOf<List<RoomTurn>>(emptyList())
        private set

    fun applySnapshot(snapshot: RoomSnapshot) {
        participants = snapshot.participants
        turns = snapshot.turns
    }

    fun applyTurn(turn: RoomTurn) {
        val existing = turns.indexOfFirst { it.id == turn.id }
        turns = if (existing >= 0) {
            turns.toMutableList().apply { this[existing] = turn }
        } else {
            turns + turn
        }
    }

    fun applyParticipant(participant: RoomParticipant) {
        val existing = participants.indexOfFirst { it.id == participant.id }
        participants = if (existing >= 0) {
            participants.toMutableList().apply { this[existing] = participant }
        } else {
            participants + participant
        }
    }

    suspend fun loadInitial() {
        try {
            applySnapshot(api.sessionRoom(sessionId))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (http: RiffetHttpException) {
            if (http.status != 404) AppLog.log("room", "sessionRoom failed: ${http.message}")
        } catch (failure: Throwable) {
            AppLog.log("room", "sessionRoom failed: ${failure.message}")
        }
    }

    suspend fun sendIfRoomRoute(
        session: Session,
        commandId: String,
        text: String,
        mentions: List<AgentMention>,
        hasSlashDestination: Boolean,
        hasAttachments: Boolean,
        hasNonAgentContext: Boolean,
    ): RoomSendResponse? {
        val route = resolveRoomSendRoute(
            session = session,
            text = text,
            mentions = mentions,
            hasSlashDestination = hasSlashDestination,
            hasAttachments = hasAttachments,
            hasNonAgentContext = hasNonAgentContext,
        ) ?: return null
        val response = api.sendRoomMessage(
            sessionId = sessionId,
            request = RoomSendRequest(
                commandId = commandId,
                text = route.text,
                targets = route.targets,
                agents = route.inlineAgents.takeIf { it.isNotEmpty() },
                includeMain = route.includeMain.takeIf { it },
            ),
        )
        response.turns.forEach(::applyTurn)
        return response
    }

    suspend fun cancelTurn(turnId: String) {
        val updated = api.cancelRoomTurn(sessionId, turnId)
        if (updated != null) applyTurn(updated)
    }

    fun mergeInto(timeline: List<TimelineItem>): List<TimelineItem> =
        mergeRoomTurnsIntoTimeline(timeline, turns)
}

@Composable
internal fun rememberRoomSessionState(
    api: RiffetApi?,
    sessionId: String,
    connected: Boolean,
): RoomSessionState? {
    val state = remember(api, sessionId) {
        if (api != null) RoomSessionState(api, sessionId) else null
    }
    LaunchedEffect(state, connected) {
        if (state == null || api == null || !connected) return@LaunchedEffect
        state.loadInitial()
        // Only open the room SSE stream when the session actually participates in a room.
        if (state.participants.isEmpty() && state.turns.isEmpty()) return@LaunchedEffect
        val stream = api.streamSessionRoom(sessionId)
        stream.events.collect { event ->
            when (event) {
                is RoomStreamEvent.Snapshot -> state.applySnapshot(event.snapshot)
                is RoomStreamEvent.Turn -> state.applyTurn(event.turn)
                is RoomStreamEvent.Participant -> state.applyParticipant(event.participant)
                is RoomStreamEvent.Unknown -> Unit
            }
        }
    }
    return state
}
