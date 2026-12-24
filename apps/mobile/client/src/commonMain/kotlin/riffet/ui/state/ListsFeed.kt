package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import riffet.contracts.RiffetNotice
import riffet.contracts.WorkflowEvent
import riffet.shared.AppLog
import riffet.shared.ListsStreamEvent
import riffet.shared.ListsStreamSession
import riffet.shared.RiffetApi
import riffet.shared.StreamConnection
import riffet.shared.listsStream

/**
 * The push side of the lists (docs/LIST-SYNC.md & docs/SERVER-LINKS.md §5): `/api/lists/stream`
 * says which list moved and [store] reads only that one. `marks` revision changes go to [onMarks];
 * `notice` events to [onNotice]; `servers` events refresh linked servers and update per-peer
 * `/api/servers/<id>/lists/stream` subscriptions automatically.
 *
 * [active] false (the app is away and nothing keeps it running) holds reads back; the latest `changed`
 * is replayed by the next [kick] instead of reading in the background.
 */
class ListsFeed(
    private val api: RiffetApi,
    private val store: SessionStore,
    private val scope: CoroutineScope,
    private val active: () -> Boolean = { true },
    private val onMarks: suspend () -> Unit = {},
    private val onNotice: suspend (RiffetNotice) -> Unit = {},
    private val onInbox: () -> Unit = {},
    private val onWorkflowEvent: (WorkflowEvent) -> Unit = {},
    private val onAgentCalls: (callerSessionId: String) -> Unit = {},
    /** Plugin events of the entry server (`serverId` `""`) and of each linked peer; `PluginHub.onListsEvent` fits here. */
    private val onPluginEvent: (serverId: String, event: ListsStreamEvent.Plugin) -> Unit = { _, _ -> },
    /** A linked peer dropped out of the server list (unlinked, or no longer outbound/compatible); `PluginHub.forget` fits here. */
    private val onPeerRemoved: (serverId: String) -> Unit = {},
) {
    private var session: ListsStreamSession? = null
    private var pending: String? = null
    private var marksRevision: Long? = null
    private val peerJobs = LinkedHashMap<String, Job>()
    private val peerSessions = LinkedHashMap<String, ListsStreamSession>()
    private val peerPending = LinkedHashMap<String, String>()

    /** Dials and serves the entry stream plus one stream per operable linked peer until cancelled. */
    suspend fun run() = coroutineScope {
        val stream = api.listsStream()
        session = stream
        launch {
            stream.connection.collect { state ->
                store.setListsPushed(state == StreamConnection.Live)
                when (state) {
                    StreamConnection.Live -> store.reachability.reached()
                    is StreamConnection.Reconnecting -> store.reachability.failed("lists")
                    StreamConnection.Connecting -> Unit
                }
            }
        }
        val peerIdentities = mutableMapOf<String, Any>()
        val peerWatcher = launch {
            store.list
                .map { state ->
                    state.servers
                        .filter { it.self != true && it.outbound && it.compatible }
                        .mapNotNull { server -> store.peerListIdentity(server.id)?.let { server.id to it } }
                        .toMap()
                }
                .distinctUntilChanged()
                .collect { peers ->
                    for (id in peerJobs.keys.toList()) {
                        if (peers[id] !== peerIdentities[id]) {
                            peerJobs.remove(id)?.cancel()
                            peerIdentities.remove(id)
                            peerSessions.remove(id)
                            peerPending.remove(id)
                            onPeerRemoved(id)
                        }
                    }
                    for ((id, identity) in peers) {
                        if (id !in peerJobs) {
                            peerIdentities[id] = identity
                            peerJobs[id] = launch { runPeer(id, identity) }
                        }
                    }
                }
        }
        try {
            stream.events.collect { event ->
                when (event) {
                    is ListsStreamEvent.Changed -> changed(event.data)
                    is ListsStreamEvent.Team -> store.replaceTeamMembers(event.members)
                    is ListsStreamEvent.LinkedTeam -> Unit
                    is ListsStreamEvent.Servers -> store.refreshServers()
                    is ListsStreamEvent.Workflows -> onWorkflowEvent(event.event)
                    is ListsStreamEvent.AgentCalls -> onAgentCalls(event.callerSessionId)
                    is ListsStreamEvent.Plugin -> onPluginEvent("", event)
                    is ListsStreamEvent.Inbox -> onInbox()
                    is ListsStreamEvent.Notice -> {
                        onInbox()
                        try {
                            onNotice(event.notice)
                        } catch (cancellation: CancellationException) {
                            throw cancellation
                        } catch (error: Throwable) {
                            AppLog.log("lists", "notice failed ${error::class.simpleName}: ${error.message}")
                        }
                    }
                }
            }
        } finally {
            peerWatcher.cancel()
            for (job in peerJobs.values) job.cancel()
            peerJobs.clear()
            peerSessions.clear()
            peerPending.clear()
            if (session === stream) session = null
            store.setListsPushed(false)
        }
    }

    private suspend fun runPeer(serverId: String, identity: Any) {
        val peerStream = api.forServer(serverId).listsStream()
        peerSessions[serverId] = peerStream
        try {
            peerStream.events.collect { event ->
                if (store.peerListIdentity(serverId) !== identity) return@collect
                when (event) {
                    is ListsStreamEvent.Changed -> peerChanged(serverId, event.data)
                    is ListsStreamEvent.LinkedTeam -> store.replaceLinkedTeamMembers(serverId, identity, event.members)
                    is ListsStreamEvent.Plugin -> onPluginEvent(serverId, event)
                    is ListsStreamEvent.Workflows -> onWorkflowEvent(event.event)
                    is ListsStreamEvent.AgentCalls -> onAgentCalls(event.callerSessionId)
                    else -> Unit
                }
            }
        } finally {
            if (peerSessions[serverId] === peerStream) {
                peerSessions.remove(serverId)
                peerPending.remove(serverId)
            }
        }
    }

    /** The network came back or the app came to the front: redial now, and read what was held back. */
    fun kick() {
        session?.kick()
        pending?.takeIf { active() }?.let(::changed)
        for ((id, peerStream) in peerSessions.toList()) {
            peerStream.kick()
            peerPending[id]?.takeIf { active() }?.let { data -> peerChanged(id, data) }
        }
    }

    private fun changed(data: String) {
        if (!active()) {
            pending = data
            return
        }
        pending = null
        val marks = MARKS.find(data)?.groupValues?.get(1)?.toLongOrNull()
        if (marks != null && marks != marksRevision) {
            marksRevision = marks
            scope.launch {
                try {
                    onMarks()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Throwable) {
                    AppLog.log("lists", "marks read failed ${error::class.simpleName}: ${error.message}")
                }
            }
        }
        store.listsChanged(data)
    }

    private fun peerChanged(serverId: String, data: String) {
        if (!active()) {
            peerPending[serverId] = data
            return
        }
        peerPending.remove(serverId)
        store.peerListsChanged(serverId, data)
    }

    private companion object {
        val MARKS = Regex("\"marks\"\\s*:\\s*(\\d+)")
    }
}
