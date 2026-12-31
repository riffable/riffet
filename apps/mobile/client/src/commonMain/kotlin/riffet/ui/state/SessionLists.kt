package riffet.ui.state

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.concurrent.Volatile
import kotlin.coroutines.CoroutineContext
import riffet.cache.ListCache
import riffet.contracts.AgentIds
import riffet.contracts.AgentMember
import riffet.contracts.AppSettings
import riffet.contracts.Attachment
import riffet.contracts.ExternalSessionImport
import riffet.contracts.LINKED_TEAM_FEATURE
import riffet.contracts.LinkedServerStatus
import riffet.contracts.LinkedTeamMember
import riffet.contracts.NativeBackendId
import riffet.contracts.Project
import riffet.contracts.ServerInfo
import riffet.contracts.Session
import riffet.contracts.SessionState
import riffet.contracts.TEAM_MEMBERS_FEATURE
import riffet.contracts.WorkItemSummary
import riffet.i18n.L10n
import riffet.shared.AttachmentRef
import riffet.shared.NativeMessageInput
import riffet.shared.NativeSessionCreateInput
import riffet.shared.PromptContextReference
import riffet.shared.RiffetApi
import riffet.shared.convertSessionToWorkItem
import riffet.shared.createIdleSession
import riffet.shared.RiffetHttpException
import riffet.shared.RiffetNetworkException
import riffet.shared.RiffetUnauthenticatedException
import riffet.shared.SessionUpdate
import riffet.shared.createProject
import riffet.shared.createSessionReceipt
import riffet.shared.deleteSession
import riffet.shared.fileReferences
import riffet.shared.importExternalSession
import riffet.shared.markAllSessionsSeen
import riffet.shared.markSessionSeen
import riffet.shared.markSessionsSeen
import riffet.shared.projects
import riffet.shared.createWorktreeProject
import riffet.shared.createHistoryProject
import riffet.shared.promoteProject
import riffet.shared.releaseTerminalHold
import riffet.shared.sessionDeletion
import riffet.shared.sessionReferences
import riffet.shared.updateProject
import riffet.shared.updateSession
import riffet.ui.composer.newClientId
import riffet.ui.home.ServerScopeKind
import riffet.ui.home.inServerScope
import riffet.ui.sessionlist.activityAt
import riffet.ui.sessionlist.isUnread
import riffet.ui.timeline.platformNowMillis

/**
 * The project and session lists behind [SessionStore.list]: the bootstrap read, the cheap polling
 * read and its transitions, linked-server list merging (`docs/SERVER-LINKS.md §5`), the lists'
 * device copy, background prefetch of conversations that moved, and metadata writes folded back
 * into the lists.
 *
 * [core] is the store's state: the open conversation is kept by its stream, and a prefetch
 * overtaken by a selection (a different epoch) must not write over it. A list entry newer than the
 * open session reaches [StoreState.selected] through it.
 */
internal class SessionLists(
    private val api: RiffetApi,
    private val scope: CoroutineScope,
    private val background: CoroutineContext,
    private val cache: ListCache?,
    private val core: StateStore,
    private val unauthenticated: StateFlow<Boolean>,
    private val signedOut: () -> Unit,
    private val prefetcher: SessionPrefetch? = null,
    /** Conversations the server deleted (here or on another device): their page, stream and device copy go. */
    private val onRemoved: (List<String>) -> Unit = {},
    private val onPeerUnlinked: (String) -> Unit,
    /** Additional windows have their own open session, but only the main store owns the linked peers. */
    private val routingOwner: SessionLists? = null,
    /** The entry server answered a read ([ServerReachability.reached]). */
    private val onReached: () -> Unit = {},
    /** A read of the entry server failed at the network level ([ServerReachability.failed]). */
    private val onUnreachable: () -> Unit = {},
) {

    private fun openSessionId(): String? = core.value.sessionId

    private val initialList = SessionListState()
    private val _list = MutableStateFlow(initialList)
    val list: StateFlow<SessionListState> = _list.asStateFlow()

    /** Commands keep their synchronous list. Mobile hosts share one prepared stream for rendering. */
    val presentation: StateFlow<SessionListPresentation> by lazy {
        list.presentations().flowOn(background)
            .stateIn(scope, SharingStarted.Eagerly, SessionListPresentation(initialList))
    }

    private val _activity = MutableSharedFlow<SessionActivity>(extraBufferCapacity = 8)
    val activity: SharedFlow<SessionActivity> = _activity.asSharedFlow()

    // Entry server's own state; merged with [peers] into [_list] by [publishMerged].
    private var entryProjects: List<Project> = emptyList()
    private var entrySessions: List<Session> = emptyList()
    private var entrySettings: AppSettings? = null
    private var entryBackendRevision: Long = 0L
    private var entryLoading: Boolean = false
    private var entryLoaded: Boolean = false
    private var entryError: String? = null
    private var entryUnreachable: Boolean = false
    private var entryCachedAt: Long? = null
    private var lastConfirmedAt: Long? = null
    private var entryCanDeleteSessions: Boolean = false
    private var entryTeamMembers: List<AgentMember>? = null
    private var selfServerId: String? = null
    private var servers: List<ServerInfo> = emptyList()
    private var localListRevision = 0L

    private val peers = LinkedHashMap<String, PeerList>()
    @Volatile private var peerSnapshot: Map<String, PeerList> = emptyMap()
    private val retiringCaches = mutableMapOf<String, Job>()
    @Volatile private var lifetime = Any()
    private val linkedTeamEnabled = LINKED_TEAM_FEATURE in api.config.features

    fun peerListIdentity(serverId: String): Any? = peerSnapshot[serverId]

    /** Capture before suspension. Unlink + relink of the same server has a new PeerList. */
    fun captureTarget(id: String): () -> Boolean {
        val owner = api.locator.serverOf(id)
        val current = captureServer(owner)
        return { current() && api.locator.serverOf(id) == owner }
    }

    private fun requireCurrent(current: () -> Boolean) {
        if (!current()) throw CancellationException("Server selection changed")
    }

    fun captureServer(owner: String?): () -> Boolean {
        val instance = lifetime
        if (routingOwner != null) {
            val current = routingOwner.captureServer(owner)
            return { instance === lifetime && !routingOwner.unauthenticated.value && current() }
        }
        val peer = owner?.let(peerSnapshot::get)
        return {
            val snapshot = peerSnapshot
            instance === lifetime && (owner == null || peer != null && !peer.retired && snapshot[owner] === peer)
        }
    }

    private var listSaveJob: Job? = null
    private var prefetchJob: Job? = null
    private var refreshJob: Job? = null
    private var projectRefreshJob: Job? = null
    private var serversRefreshJob: Job? = null
    private var bootstrapSucceeded = false

    var refreshedAt = 0L
        private set

    /** Each session's state at the last list read; null until the first, which has nothing to compare. */
    private var knownStates: Map<String, SessionState>? = null

    private var settingsWrites = 0L
    private var projectReads = 0L
    private var projectApplied = 0L
    private var projectWrites = 0L
    private var projectsRevision: Long? = null
    private var projectsRevisionLoaded = false
    private var requestedProjectsRevision: Long? = null
    private val workItems = WorkItemReads(
        scope, api, background,
        enabled = { !unauthenticated.value },
        bootstrap = { refreshJob?.takeIf { it.isActive } },
        onChange = { publishMerged() },
        onFailure = { if (it is RiffetUnauthenticatedException) signedOut() },
    )

    private val reads = SessionReads(
        scope, api, background,
        enabled = { !unauthenticated.value },
        bootstrap = { refreshJob?.takeIf { it.isActive } ?: if (needsBootstrap()) startRefresh() else null },
        held = { entrySessions },
        onFailure = { if (it is RiffetUnauthenticatedException) signedOut() },
        onAnswer = { next, removed -> acceptSessions(null, next, removed) },
    )

    private fun needsBootstrap() = !bootstrapSucceeded && (refreshJob != null || cache != null)

    /** Rebuilds the merged [SessionListState] from entry + all loaded linked peers and updates [api.locator]. */
    private fun publishMerged(localChange: Boolean = false) {
        if (localChange) localListRevision++
        val peerProjects = ArrayList<Project>()
        val peerSessions = ArrayList<Session>()
        var mergedWorkItems = workItems.items
        val linkedStatus = LinkedHashMap<String, LinkedServerStatus>()
        val linkedTeam = LinkedHashMap<String, LinkedTeamList>()
        for (peer in peers.values) {
            linkedStatus[peer.serverId] = peer.status
            if (!peer.loaded) continue
            peer.syncProjection(api.locator)
            val keptProjects = peer.cachedKeptProjects
            val keptSessions = peer.cachedKeptSessions
            peer.teamMembers?.let { linkedTeam[peer.serverId] = LinkedTeamList(it, keptProjects, keptSessions) }
            peer.workItems.items?.let { items ->
                val current = mergedWorkItems
                mergedWorkItems = if (current.isNullOrEmpty()) items else if (items.isEmpty()) current else current + items
            }
            peerProjects.addAll(keptProjects)
            peerSessions.addAll(keptSessions)
        }
        val mergedProjects = if (peerProjects.isEmpty()) entryProjects else entryProjects + peerProjects
        val mergedSessions = if (peerSessions.isEmpty()) {
            entrySessions
        } else {
            mergeSessionsDescending(entrySessions, peerSessions)
        }
        _list.value = SessionListState(
            projects = mergedProjects,
            sessions = mergedSessions,
            settings = entrySettings,
            backendRevision = entryBackendRevision,
            loading = entryLoading,
            loaded = entryLoaded,
            error = entryError,
            unreachable = entryUnreachable,
            cachedAt = entryCachedAt,
            canDeleteSessions = entryCanDeleteSessions,
            workItems = mergedWorkItems,
            teamMembers = entryTeamMembers,
            selfServerId = selfServerId,
            servers = servers,
            linkedStatus = linkedStatus,
            objectServers = api.locator.snapshot(),
            localListRevision = localListRevision,
            linkedTeam = linkedTeam,
        )
    }

    /**
     * Opens a list holder for each linked server this entry may operate and whose protocol it speaks,
     * and closes any that were removed, unlinked, or lost outbound permission.
     */
    private fun adoptServers(nextServers: List<ServerInfo>, explicitSelfId: String? = null, publish: Boolean = true) {
        selfServerId = explicitSelfId ?: nextServers.firstOrNull { it.self == true }?.id ?: selfServerId
        servers = nextServers
        val wanted = nextServers
            .filter { it.self != true && it.outbound && it.compatible }
            .associateBy { it.id }
        val listed = nextServers.mapTo(HashSet()) { it.id }
        for (id in peers.keys.toList()) {
            if (id !in wanted) closePeer(id, forgetCache = id !in listed)
        }
        for ((id, info) in wanted) {
            val existing = peers[id]
            if (existing == null) {
                val peer = PeerList(
                    id, api.forServer(id), cache?.forPeer(id, retiringCaches[id]), scope, background, unauthenticated,
                    bootstrap = ::startPeerRefresh,
                    onWorkItems = { publishMerged() },
                    onFailure = ::peerOffline,
                    onSessions = ::acceptSessions,
                )
                if (!info.online) peer.status = LinkedServerStatus.OFFLINE
                peers[id] = peer
                peerSnapshot = peers.toMap()
                startPeerRefresh(peer)
            } else if (!info.online) {
                existing.status = LinkedServerStatus.OFFLINE
            } else if (existing.status == LinkedServerStatus.OFFLINE || !existing.bootstrapSucceeded) {
                startPeerRefresh(existing)
            }
        }
        if (publish) publishMerged()
    }

    private fun closePeer(serverId: String, forgetCache: Boolean) {
        val peer = peers.remove(serverId) ?: return
        peerSnapshot = peers.toMap()
        peer.retired = true
        peer.reads.cancel()
        peer.workItems.cancelRead()
        peer.refreshJob?.cancel()
        peer.projectRefreshJob?.cancel()
        peer.saveJob?.cancel()
        onPeerUnlinked(serverId)
        api.locator.forgetServer(serverId)
        val target = peer.cache ?: return
        // Cancelling a save cannot interrupt a blocking write. Re-linking must wait for the
        // old copy to drain and, when removed entirely, for its deletion to finish too.
        val retiring = scope.launch(start = CoroutineStart.LAZY) {
            try {
                runCatching { target.retire(forgetCache) }
            } finally {
                if (retiringCaches[serverId] === coroutineContext[Job]) retiringCaches.remove(serverId)
            }
        }
        retiringCaches[serverId] = retiring
        retiring.start()
    }

    /** Re-reads `GET /api/servers` after the entry lists stream announces a `servers` event. */
    fun refreshServers() {
        if (routingOwner != null) return routingOwner.refreshServers()
        if (unauthenticated.value) return
        if (serversRefreshJob?.isActive == true) return
        serversRefreshJob = scope.launch {
            try {
                val next = withContext(background) { api.servers() }
                adoptServers(next)
                scheduleListSave()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (error is RiffetUnauthenticatedException) signedOut()
            }
        }
    }

    // Forwarding preserves the response status, so a peer 401 is ambiguous. Keep it local.
    private fun peerOffline(peer: PeerList) {
        if (peer.retired || peers[peer.serverId] !== peer) return
        peer.status = LinkedServerStatus.OFFLINE
        publishMerged()
    }

    private fun startPeerRefresh(peer: PeerList): Job {
        peer.refreshJob?.takeIf { it.isActive }?.let { return it }
        val job = scope.launch(start = CoroutineStart.LAZY) {
            if (!peer.loaded) restorePeerList(peer)
            if (peer.retired) return@launch
            peer.status = LinkedServerStatus.LOADING
            publishMerged()
            try {
                val read = peer.reads.begin()
                val workItemRead = peer.workItems.begin()
                val projectRead = ++peer.projectReads
                val projectWritesAtStart = peer.projectWrites
                val teamWritesAtStart = peer.teamWrites
                val sessionsAtStart = peer.sessions
                val (bootstrap, reconciled) = withContext(background) {
                    val result = peer.api.bootstrap()
                    result to reconcileSessions(sessionsAtStart, result.sessions)
                }
                if (peer.retired || peers[peer.serverId] !== peer) return@launch
                peer.bootstrapSucceeded = true
                peer.status = LinkedServerStatus.FRESH
                val fresh = peer.reads.acceptBootstrap(read, bootstrap)
                val freshProjects = projectRead == peer.projectReads && projectRead > peer.projectApplied && projectWritesAtStart == peer.projectWrites
                if (freshProjects) peer.projectApplied = projectRead
                bootstrap.revisions?.let { revisions ->
                    if (freshProjects) {
                        peer.projectsRevision = revisions.projects
                        peer.projectsRevisionLoaded = true
                    }
                }
                val held = peer.sessions
                if (freshProjects) peer.projects = bootstrap.projects
                if (linkedTeamEnabled) peer.acceptTeamBootstrap(teamWritesAtStart, bootstrap.linkedTeamMembers)
                if (fresh) {
                    peer.sessions = if (held === sessionsAtStart) reconciled else reconcileSessions(held, bootstrap.sessions)
                }
                peer.workItems.accept(workItemRead, bootstrap.workItemSummaries, bootstrap.revisions?.workItems)
                peer.loaded = true
                publishMerged()
                schedulePeerSave(peer)
                if (fresh) {
                    confirmRemoved(held, peer.sessions, peer.api)
                    observeSessions(_list.value.sessions)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                peerOffline(peer)
            }
        }
        peer.refreshJob = job
        job.start()
        return job
    }

    private suspend fun restorePeerList(peer: PeerList) {
        val stored = peer.cache?.let { runCatching { it.loadList() }.getOrNull() } ?: return
        if (peer.loaded || peer.retired) return
        peer.projects = stored.projects
        peer.sessions = stored.sessions
        peer.loaded = true
        publishMerged()
    }

    private fun schedulePeerSave(peer: PeerList) {
        val peerCache = peer.cache ?: return
        if (peer.retired) return
        peer.saveJob?.cancel()
        peer.saveJob = scope.launch {
            delay(SAVE_DELAY_MILLIS)
            if (peer.retired || !peer.bootstrapSucceeded) return@launch
            runCatching { peerCache.saveList(peer.projects, peer.sessions, settings = null) }
        }
    }

    /** A push belongs to the server that sent it. Only the host's fallback poll visits all peers. */
    fun listsChanged(data: String?) {
        if (unauthenticated.value) return
        refreshProjects(data.revision(PROJECTS_PATTERN))
        workItems.changed(data.revision(WORK_ITEMS_PATTERN))
        reads.changed(data.revision(REVISION_PATTERN))
    }

    fun peerListsChanged(serverId: String, data: String?) {
        if (unauthenticated.value) return
        val peer = peers[serverId] ?: return
        refreshPeerProjects(peer, data.revision(PROJECTS_PATTERN))
        peer.workItems.changed(data.revision(WORK_ITEMS_PATTERN))
        peer.reads.changed(data.revision(REVISION_PATTERN))
    }

    fun replaceLinkedTeamMembers(serverId: String, peerIdentity: Any, members: List<LinkedTeamMember>) {
        if (!linkedTeamEnabled || unauthenticated.value) return
        val peer = peers[serverId] ?: return
        if (peer !== peerIdentity || peer.retired) return
        peer.replaceTeam(members)
        publishMerged()
    }

    private fun refreshPeerProjects(peer: PeerList, revision: Long?) {
        if (unauthenticated.value || peer.retired) return
        if (peer.projectsRevisionLoaded && (revision == null || revision == peer.projectsRevision)) return
        if (peer.projectRefreshJob?.isActive == true && peer.requestedProjectsRevision == revision) return
        peer.projectRefreshJob?.cancel()
        peer.requestedProjectsRevision = revision
        val job = scope.launch(start = CoroutineStart.LAZY) {
            peer.refreshJob?.takeIf { it.isActive }?.join()
            if (unauthenticated.value || peer.retired) return@launch
            if (revision != null && peer.projectsRevisionLoaded && revision == peer.projectsRevision) return@launch
            val read = ++peer.projectReads
            val writesAtStart = peer.projectWrites
            try {
                val projects = withContext(background) { peer.api.projects() }
                if (peer.retired || read != peer.projectReads || read <= peer.projectApplied || writesAtStart != peer.projectWrites) return@launch
                peer.projectApplied = read
                peer.projectsRevision = revision
                peer.projectsRevisionLoaded = true
                peer.projects = projects
                publishMerged()
                schedulePeerSave(peer)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                if (read == peer.projectReads) peerOffline(peer)
            }
        }
        peer.projectRefreshJob = job
        job.start()
    }

    /** Project metadata has its own revision: conversation activity must not re-read projects. */
    private fun refreshProjects(revision: Long?) {
        if (unauthenticated.value || projectsRevisionLoaded && (revision == null || revision == projectsRevision)) return
        if (projectRefreshJob?.isActive == true && requestedProjectsRevision == revision) return
        projectRefreshJob?.cancel()
        requestedProjectsRevision = revision
        val job = scope.launch(start = CoroutineStart.LAZY) {
            // A bootstrap owns the initial project snapshot; do not race it with another read.
            refreshJob?.takeIf { it.isActive }?.join()
            if (unauthenticated.value) return@launch
            // The bootstrap may have read this very revision.
            if (revision != null && projectsRevisionLoaded && revision == projectsRevision) return@launch
            val read = ++projectReads
            val writesAtStart = projectWrites
            try {
                val projects = withContext(background) { api.projects() }
                if (read != projectReads || read <= projectApplied || writesAtStart != projectWrites) return@launch
                projectApplied = read
                projectsRevision = revision
                projectsRevisionLoaded = true
                entryProjects = projects
                publishMerged()
                scheduleListSave()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (error is RiffetUnauthenticatedException) signedOut()
                // Keep the applied revision: the next push retries this failed read.
            }
        }
        projectRefreshJob = job
        job.start()
    }

    fun applySavedSettings(settings: AppSettings) {
        settingsWrites++
        entrySettings = settings
        publishMerged()
        scheduleListSave()
    }

    fun invalidateBackendCatalog() {
        entryBackendRevision++
        publishMerged()
    }

    fun refresh() {
        if (routingOwner != null) return routingOwner.refresh()
        if (!unauthenticated.value) startRefresh()
    }

    /** Wake, manual refresh and recovery share the same bootstrap while it is in flight. */
    private fun startRefresh(): Job {
        refreshJob?.takeIf { it.isActive }?.let { return it }
        // Publish the job before starting: restoring a cache can immediately wake a list collector.
        val job = scope.launch(start = CoroutineStart.LAZY) {
            entryLoading = true
            entryError = null
            entryUnreachable = false
            if (!entryLoaded) restoreList(publish = false)
            entryLoading = true
            entryError = null
            entryUnreachable = false
            publishMerged()
            try {
                val read = reads.begin()
                val writesAtStart = settingsWrites
                val workItemRead = workItems.begin()
                val projectRead = ++projectReads
                val projectWritesAtStart = projectWrites
                val sessionsAtStart = entrySessions
                // Decoding and reconciling the whole list took the caller's (main) thread for tens of milliseconds.
                val (bootstrap, reconciled) = withContext(background) {
                    val result = api.bootstrap()
                    result to reconcileSessions(sessionsAtStart, result.sessions)
                }
                bootstrapSucceeded = true
                refreshedAt = platformNowMillis()
                lastConfirmedAt = refreshedAt
                onReached()
                val fresh = reads.acceptBootstrap(read, bootstrap)
                val freshProjects = projectRead == projectReads && projectRead > projectApplied && projectWritesAtStart == projectWrites
                if (freshProjects) projectApplied = projectRead
                bootstrap.revisions?.let { revisions ->
                    if (freshProjects) {
                        projectsRevision = revisions.projects
                        projectsRevisionLoaded = true
                    }
                }
                val held = entrySessions
                if (freshProjects) entryProjects = bootstrap.projects
                if (fresh) {
                    entrySessions = if (held === sessionsAtStart) reconciled else reconcileSessions(held, bootstrap.sessions)
                }
                if (writesAtStart == settingsWrites) entrySettings = bootstrap.settings
                entryLoading = false
                entryLoaded = true
                entryCachedAt = null
                entryCanDeleteSessions = bootstrap.protocol?.features?.contains(DELETE_FEATURE) == true
                workItems.accept(workItemRead, bootstrap.workItemSummaries, bootstrap.revisions?.workItems)
                entryTeamMembers = bootstrap.teamMembers?.filter { it.archivedAt == null }
                    ?: entryTeamMembers.takeIf { bootstrap.protocol?.features?.contains(TEAM_MEMBERS_FEATURE) == true }
                adoptServers(bootstrap.servers.orEmpty(), bootstrap.serverId)
                // Re-refresh already-open peers on manual refresh too so stale peer lists recover.
                for (peer in peers.values) {
                    if (peer.bootstrapSucceeded) startPeerRefresh(peer)
                }
                scheduleListSave()
                if (fresh) confirmRemoved(held, entrySessions, api)
                if (fresh) observeSessions(_list.value.sessions)
                prefetch(entrySessions)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (error is RiffetUnauthenticatedException) signedOut()
                entryLoading = false
                entryLoaded = true
                entryError = if (error is RiffetUnauthenticatedException) UNAUTHENTICATED_REASON else error.message ?: L10n.uiText("sessionList.loadFailed")
                entryUnreachable = error is RiffetNetworkException
                if (entryUnreachable && entryCachedAt == null) entryCachedAt = lastConfirmedAt
                publishMerged()
                if (entryUnreachable) onUnreachable()
            }
        }
        refreshJob = job
        job.start()
        return job
    }

    suspend fun pollSessions() {
        if (unauthenticated.value) return
        // A bootstrap also refreshes linked servers.
        val refreshing = refreshJob?.isActive == true || needsBootstrap()
        reads.poll()
        if (refreshing || unauthenticated.value) return
        for (peer in peers.values.toList()) {
            if (peer.status != LinkedServerStatus.OFFLINE) {
                runCatching { peer.reads.poll() }.onFailure { if (it is CancellationException) throw it }
            }
        }
    }

    /** Clears any stale offline/load error once a poll proves the entry server reachable again. */
    private fun noteEntryReachable() {
        lastConfirmedAt = platformNowMillis()
        onReached()
        if (entryError != null || entryUnreachable || entryCachedAt != null) {
            val hadError = entryError != null
            entryError = null
            entryUnreachable = false
            entryCachedAt = null
            publishMerged()
            if (hadError && refreshJob?.isActive != true) startRefresh()
        }
    }

    /** Only the original server instance can publish a completed poll or a push response. */
    private fun acceptSessions(peer: PeerList?, sessions: List<Session>?, removed: List<String>) {
        if (peer == null) noteEntryReachable() else peer.status = LinkedServerStatus.FRESH
        if (sessions == null) {
            if (peer != null) publishMerged()
            return
        }
        if (peer == null) {
            entrySessions = sessions
            entryLoaded = true
        } else {
            peer.sessions = sessions
            peer.loaded = true
        }
        publishMerged()
        confirmGone(removed, peer?.api ?: api)
        // The open session's stream sends its own `session` frames; a list read only wins when it
        // is newer, or it would put back a state the stream has already moved past.
        core.value.selected?.let { open ->
            sessions.firstOrNull { it.id == open.id && it.updatedAt > open.updatedAt }?.let {
                if (it.state != open.state) log("poll replaces selected ${open.state}@${open.updatedAt} -> ${it.state}@${it.updatedAt}")
                core.update { s -> if (s.selected?.id == it.id && s.selected.updatedAt < it.updatedAt) s.copy(selected = it) else s }
            }
        }
        if (peer != null) {
            schedulePeerSave(peer)
            observeSessions(_list.value.sessions)
            return
        }
        scheduleListSave()
        val merged = _list.value.sessions
        val moved = observeSessions(merged)
        log("poll n=${merged.size} active=${merged.count { it.state.active }} moved=${moved.joinToString(",") { "${shortId(it.session.id)}:${it.session.state}" }}")
        moved.takeIf { it.isNotEmpty() }?.let { prefetch(it.map { alert -> alert.session }) }
    }

    /**
     * The next list read only sets the baseline: whatever moved before it raises no alert. It reads
     * in full (no etag, or a 304 would leave no baseline) and a read already in flight is dropped.
     */
    fun forgetStates() {
        knownStates = null

        reads.invalidate()
    }

    private fun observeSessions(sessions: List<Session>): List<SessionAlert> {
        val alerts = knownStates?.let { sessionAlerts(it, sessions) }.orEmpty()
        knownStates = sessions.associate { it.id to it.state }
        _activity.tryEmit(SessionActivity(sessions, alerts))
        return alerts
    }

    /** [SessionStore.latestReply] for a conversation that is not open: from the device copy. */
    suspend fun storedReply(session: Session): String? {
        return prefetcher?.storedReply(session, captureTarget(session.id))
    }

    private suspend fun restoreList(publish: Boolean = true) {
        val stored = cache?.let { runCatching { it.loadList() }.getOrNull() } ?: return
        if (entryLoaded) return
        entryProjects = stored.projects
        entrySessions = stored.sessions
        entrySettings = stored.settings
        entryLoaded = true
        entryCachedAt = stored.savedAt
        lastConfirmedAt = stored.savedAt
        entryTeamMembers = stored.teamMembers
        selfServerId = stored.serverId
        if (!stored.servers.isNullOrEmpty()) {
            adoptServers(stored.servers, stored.serverId, publish = publish)
        } else if (publish) {
            publishMerged()
        }
    }

    /** Capture the last list without depending on the soon-to-be-cancelled store scope. */
    internal fun captureFinalFlush(): suspend () -> Unit {
        val writes = ArrayList<suspend () -> Unit>()
        cache?.let { entryCache ->
            listSaveJob?.cancel()
            listSaveJob = null
            if (entryCachedAt == null && (entryLoaded || entryProjects.isNotEmpty() || entrySessions.isNotEmpty())) {
                val p = entryProjects
                val s = entrySessions
                val cfg = entrySettings
                val tm = entryTeamMembers
                val sid = selfServerId
                val srvs = servers.takeIf { it.isNotEmpty() }
                writes.add { runCatching { entryCache.saveList(p, s, cfg, tm, sid, srvs) } }
            }
        }
        for (peer in peers.values) {
            val peerCache = peer.cache ?: continue
            peer.saveJob?.cancel()
            peer.saveJob = null
            if (peer.bootstrapSucceeded) {
                val p = peer.projects
                val s = peer.sessions
                writes.add { runCatching { peerCache.saveList(p, s, settings = null) } }
            }
        }
        return { for (write in writes) write() }
    }

    private fun scheduleListSave() {
        val cache = cache ?: return
        listSaveJob?.cancel()
        listSaveJob = scope.launch {
            delay(SAVE_DELAY_MILLIS)
            if (entryCachedAt != null) return@launch
            runCatching {
                cache.saveList(
                    entryProjects,
                    entrySessions,
                    entrySettings,
                    entryTeamMembers,
                    selfServerId,
                    servers.takeIf { it.isNotEmpty() },
                )
            }
        }
    }

    /**
     * Brings the stored transcripts of recently active conversations up to date, one at a time.
     */
    private fun prefetch(sessions: List<Session>) {
        val sync = prefetcher ?: return
        if (unauthenticated.value || prefetchJob?.isActive == true) return
        val offline = peers.values.filter { it.status == LinkedServerStatus.OFFLINE }.mapTo(HashSet()) { it.serverId }
        val owners = api.locator.snapshot()
        val sources = peers.toMap()
        prefetchJob = scope.launch {
            val candidates = sync.candidates(sessions, owners, offline)
            for (session in candidates) {
                if (unauthenticated.value) break
                val owner = owners[session.id]
                if (session.id == openSessionId() || owner != api.locator.serverOf(session.id)) continue
                if (owner != null && sources[owner] !== peers[owner]) continue
                val current = captureTarget(session.id)
                try {
                    sync.prefetch(session, current)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Throwable) {
                    // One unreachable conversation must not stop the others; the next refresh retries.
                }
            }
        }
    }

    fun reportListError(message: String) {
        entryError = message
        entryUnreachable = false
        publishMerged()
    }

    suspend fun openDirectory(path: String, serverId: String? = null): Project {
        val target = serverId?.takeIf { it.isNotEmpty() }
        val current = captureServer(target)
        requireCurrent(current)
        val targetApi = api.forServer(target)
        var project = targetApi.createProject(cwd = path)
        requireCurrent(current)
        if (project.archivedAt != null) {
            project = targetApi.updateProject(project.id, archived = false)
            requireCurrent(current)
        }
        return publishProject(project, target)
    }

    suspend fun createWorktreeProject(projectId: String, name: String?): Project =
        createDerivedProject(projectId, api.locator.serverOf(projectId)) { it.createWorktreeProject(projectId, name = name) }

    suspend fun createHistoryProject(projectId: String, revisionId: String, requestId: String, serverId: String?): Project =
        createDerivedProject(projectId, serverId?.takeIf { it.isNotEmpty() }) { it.createHistoryProject(projectId, revisionId, requestId) }

    private suspend fun createDerivedProject(projectId: String, target: String?, create: suspend (RiffetApi) -> Project): Project {
        val current = captureTarget(projectId)
        requireCurrent { api.locator.serverOf(projectId) == target && current() }
        val project = create(api.forServer(target))
        requireCurrent(current)
        return publishProject(project, target)
    }

    suspend fun promoteProject(id: String, name: String): Project =
        createDerivedProject(id, api.locator.serverOf(id)) { it.promoteProject(id, name) }

    private fun publishProject(project: Project, target: String?): Project {
        if (target != null) {
            api.locator.locateOne(project.id, target)
            peers[target]?.let { peer ->
                peer.projectWrites++
                peer.projects = peer.projects.filterNot { it.id == project.id } + project
                peer.loaded = true
                schedulePeerSave(peer)
            }
        } else {
            projectWrites++
            entryProjects = entryProjects.filterNot { it.id == project.id } + project
            scheduleListSave()
        }
        publishMerged(localChange = true)
        return project
    }

    suspend fun setProjectPinned(id: String, pinned: Boolean): Project {
        val target = api.locator.serverOf(id)
        val current = captureTarget(id)
        val project = api.forServer(target).updateProject(id, name = null, tags = null, archived = null, pinned = pinned)
        requireCurrent(current)
        if (target != null) {
            api.locator.locateOne(project.id, target)
            peers[target]?.let { peer ->
                peer.projectWrites++
                val index = peer.projects.indexOfFirst { it.id == project.id }
                peer.projects = if (index < 0) peer.projects + project else peer.projects.toMutableList().also { it[index] = project }
                schedulePeerSave(peer)
            }
        } else {
            projectWrites++
            val index = entryProjects.indexOfFirst { it.id == project.id }
            entryProjects = if (index < 0) entryProjects + project else entryProjects.toMutableList().also { it[index] = project }
            scheduleListSave()
        }
        publishMerged(localChange = true)
        return project
    }

    /**
     * Deletes [id] with the side chats the user confirmed ([sessionIds], from [SessionStore.deletionPreview]).
     * A 410 means it is gone already (a lost answer, another device): the same outcome.
     */
    suspend fun deleteSession(id: String, sessionIds: List<String>): List<String> {
        val current = captureTarget(id)
        val removed = try {
            api.deleteSession(id, sessionIds).sessionIds
        } catch (gone: RiffetHttpException) {
            if (gone.status != 410 || gone.code != SESSION_DELETED) throw gone
            sessionIds
        }
        requireCurrent(current)
        removeLocally(removed)
        return removed
    }

    /** Removes [ids] now; a list read already in flight from before is dropped, so it cannot put them back. */
    fun removeLocally(ids: List<String>) {
        if (ids.isEmpty()) return
        val gone = ids.toSet()
        reads.invalidate()

        entrySessions = entrySessions.filterNot { it.id in gone }
        for (peer in peers.values) {
            if (peer.sessions.any { it.id in gone }) {
                peer.reads.invalidate()

                peer.sessions = peer.sessions.filterNot { it.id in gone }
                schedulePeerSave(peer)
            }
        }
        knownStates = knownStates?.minus(gone)
        publishMerged(localChange = true)
        scheduleListSave()
        onRemoved(ids)
    }

    private fun confirmRemoved(held: List<Session>, fresh: List<Session>, targetApi: RiffetApi) {
        val present = fresh.mapTo(HashSet()) { it.id }
        confirmGone(held.map { it.id }.filterNot { it in present }, targetApi)
    }

    private fun confirmGone(missing: List<String>, targetApi: RiffetApi) {
        if (missing.isEmpty() || !entryCanDeleteSessions) return
        scope.launch {
            val deleted = missing.filter { id ->
                try {
                    withContext(background) { targetApi.sessionDeletion(id) }
                    false
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: RiffetHttpException) {
                    error.status == 410 && error.code == SESSION_DELETED
                } catch (_: Throwable) {
                    false
                }
            }
            if (deleted.isNotEmpty()) onRemoved(deleted)
        }
    }

    suspend fun updateSession(id: String, body: SessionUpdate): Session {
        val owner = api.locator.serverOf(id)
        val current = captureTarget(id)
        val updated = api.forServer(owner).updateSession(id, body)
        requireCurrent(current)
        if (updated.id == id) applySession(updated, owner, localChange = true)
        return updated
    }

    fun supportsWorkItems(serverId: String): Boolean {
        if (routingOwner != null) return routingOwner.supportsWorkItems(serverId)
        return if (serverId.isEmpty()) workItems.items != null else peers[serverId]?.workItems?.items != null
    }

    suspend fun updateWorkItemStatus(id: String, status: String): WorkItemSummary {
        if (routingOwner != null) return routingOwner.updateWorkItemStatus(id, status)
        val owner = api.locator.serverOf(id)
        val current = captureTarget(id)
        val summaries = workItemsFor(owner)
        val known = summaries.items
        if ((known != null || entryLoaded) && known.orEmpty().none { it.id == id }) {
            throw CancellationException("Task is no longer in the list")
        }
        val updated = withContext(background) { api.forServer(owner).updateWorkItemStatus(id, status) }
        requireCurrent(current)
        if (!unauthenticated.value) {
            summaries.apply(updated)
            publishMerged(localChange = true)
        }
        return updated
    }

    suspend fun convertSessionToWorkItem(id: String): Session {
        val owner = api.locator.serverOf(id)
        val current = captureTarget(id)
        if (routingOwner != null) {
            val session = routingOwner.convertSessionToWorkItem(id)
            requireCurrent(current)
            if (core.value.selected?.id == id) core.replaceSelected(session)
            return session
        }
        if (knownSession(id) == null) throw CancellationException("Session is no longer in the list")
        val summaries = workItemsFor(owner)
        val result = withContext(background) { api.forServer(owner).convertSessionToWorkItem(id) }
        requireCurrent(current)
        if (!unauthenticated.value) {
            summaries.apply(result.workItem)
            (peers[owner]?.reads ?: reads).invalidate()
            applySession(result.session, owner, localChange = true)
        }
        return result.session
    }

    private fun workItemsFor(owner: String?): WorkItemReads =
        if (owner == null) workItems else peers[owner]?.workItems ?: throw CancellationException("Server selection changed")

    fun applySession(session: Session, serverId: String? = null, localChange: Boolean = false) {
        val owner = serverId?.takeIf { it.isNotEmpty() }
            ?: api.locator.serverOf(session.id)
            ?: api.locator.serverOf(session.projectId)
        if (owner != null) {
            api.locator.locateOne(session.id, owner)
            peers[owner]?.let { peer ->
                val index = peer.sessions.indexOfFirst { it.id == session.id }
                peer.sessions = if (index < 0) listOf(session) + peer.sessions else peer.sessions.toMutableList().also { it[index] = session }
                peer.loaded = true
                schedulePeerSave(peer)
            }
        } else {
            val index = entrySessions.indexOfFirst { it.id == session.id }
            entrySessions = if (index < 0) listOf(session) + entrySessions else entrySessions.toMutableList().also { it[index] = session }
            scheduleListSave()
        }
        publishMerged(localChange)
        core.value.selected?.takeIf { it.id == session.id }?.let { open ->
            if (open.state != session.state) log("selected ${open.state} -> ${session.state}@${session.updatedAt}")
            core.replaceSelected(session)
        }
    }

    private val seenReports = mutableMapOf<String, Job>()
    private val seenAgain = mutableSetOf<String>()

    /** The open copy when it is this conversation (its stream is the freshest), else the list's. */
    private fun knownSession(id: String): Session? =
        core.value.selected?.takeIf { it.id == id } ?: _list.value.sessions.firstOrNull { it.id == id }

    fun markSeen(id: String) {
        if (seenReports[id]?.isActive == true) { seenAgain += id; return }
        if (knownSession(id)?.let(::isUnread) != true) return
        val current = captureTarget(id)
        seenReports[id] = scope.launch {
            do {
                seenAgain -= id
                delay(SEEN_REPORT_DELAY_MS)
                if (!current()) break
                val latest = knownSession(id)?.takeIf(::isUnread) ?: continue
                try {
                    mergeSeen(id, activityAt(latest))
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Throwable) {
                    log("mark seen $id failed: ${error.message}")
                }
            } while (id in seenAgain)
            seenReports -= id
        }
    }

    /** Reports a read time kept on this device before the server had read state; the server never moves it back. */
    suspend fun mergeSeen(id: String, activityAt: String) {
        val current = captureTarget(id)
        val target = api.forServer(api.locator.serverOf(id))
        val seen = withContext(background) { target.markSessionSeen(id, activityAt) }
        if (current() && seen.id == id) applySeen(seen)
    }

    private fun applySeen(seen: Session) {
        val held = knownSession(seen.id)
        applySession(
            if (held == null || seen.updatedAt >= held.updatedAt) seen
            else held.copy(seenActivityAt = seen.seenActivityAt ?: held.seenActivityAt),
        )
    }

    /** Mark all as seen across the entry server and every reachable linked peer. */
    suspend fun markAllSeen() {
        withContext(background) { api.markAllSessionsSeen() }
        entrySessions = entrySessions.map { if (isUnread(it)) it.copy(seenActivityAt = activityAt(it)) else it }
        for (peer in peers.values.toList()) {
            if (peer.status == LinkedServerStatus.OFFLINE) continue
            try {
                withContext(background) { peer.api.markAllSessionsSeen() }
                if (peer.retired) continue
                peer.sessions = peer.sessions.map { if (isUnread(it)) it.copy(seenActivityAt = activityAt(it)) else it }
                schedulePeerSave(peer)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                // One unreachable peer does not undo the entry server's mark-all-seen.
            }
        }
        publishMerged(localChange = true)
        scheduleListSave()
    }

    /** Marks the entry server and only the linked sessions visible in the selected workbench scope. */
    suspend fun markServerScopeSeen(serverScope: ServerScopeKind, peerId: String?) {
        val snapshot = _list.value
        val idsByServer = snapshot.sessions
            .filter { inServerScope(it, serverScope, peerId, snapshot) }
            .groupBy { snapshot.objectServers[it.id] ?: snapshot.objectServers[it.projectId] }
        val targets = peers.values.filter { peer ->
            peer.status != LinkedServerStatus.OFFLINE && snapshot.servers.any { it.id == peer.serverId && it.online }
                && peer.serverId in idsByServer
        }
        val current = captureServer(null)

        fun applyReceipt(held: List<Session>, started: List<Session>, seenIds: Set<String>): List<Session> {
            val seenAt = started.filter { it.id in seenIds }.associate { it.id to activityAt(it) }
            return held.map { session ->
                val time = seenAt[session.id]
                if (time != null && time > session.seenActivityAt.orEmpty()) {
                    session.copy(seenActivityAt = time)
                } else session
            }
        }

        val destinations: List<PeerList?> = if (serverScope == ServerScopeKind.PEER) targets else listOf(null) + targets
        val failures = coroutineScope {
            destinations.map { peer ->
                async {
                    requireCurrent(current)
                    if (peer?.retired == true) return@async null
                    val started = if (peer == null) entrySessions else idsByServer.getValue(peer.serverId)
                    val ids = if (peer == null) null else started.map { it.id }
                    val seenIds = try {
                        withContext(background) { (peer?.api ?: api).markSessionsSeen(ids) }
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (error: Exception) {
                        requireCurrent(current)
                        return@async error.takeUnless { peer?.retired == true }
                    }
                    requireCurrent(current)
                    if (peer == null) {
                        entrySessions = applyReceipt(entrySessions, started, seenIds)
                        publishMerged(localChange = true)
                        scheduleListSave()
                    } else if (!peer.retired) {
                        peer.sessions = applyReceipt(peer.sessions, started, seenIds)
                        publishMerged(localChange = true)
                        schedulePeerSave(peer)
                    }
                    null
                }
            }.awaitAll()
        }
        failures.filterNotNull().firstOrNull()?.let { throw it }
    }

    suspend fun createSession(
        projectId: String,
        prompt: String,
        attachments: List<Attachment>,
        backendId: NativeBackendId?,
        backendProfileId: String?,
        model: String?,
        mode: String?,
        approval: String?,
        context: List<PromptContextReference> = emptyList(),
        agentId: String? = null,
        toolGroups: List<String>? = null,
        extensionsOff: List<String>? = null,
        agentMemberId: String? = null,
        serverId: String? = null,
    ): Session {
        val text = prompt.trim()
        val target = serverId?.takeIf { it.isNotEmpty() } ?: api.locator.serverOf(projectId)
        val current = captureServer(target)
        requireCurrent(current)
        val result = api.forServer(target).createSessionReceipt(
            NativeSessionCreateInput(
                clientSessionId = newClientId(),
                projectId = projectId,
                backendId = backendId?.takeIf { agentId == null } ?: agentId?.let(AgentIds::builtin),
                agentId = agentId?.takeIf { AgentIds.builtin(it) == null },
                backendProfileId = backendProfileId,
                model = model?.takeIf { it.isNotBlank() },
                mode = mode?.takeIf { it.isNotBlank() },
                approval = approval?.takeIf { it.isNotBlank() },
                toolGroups = toolGroups,
                extensionsOff = extensionsOff,
                agentMemberId = agentMemberId,
                initialMessage = NativeMessageInput(
                    commandId = newClientId(),
                    text = text,
                    attachments = attachments.takeIf { it.isNotEmpty() }?.map { AttachmentRef(it.id) },
                    context = context.fileReferences(),
                    references = context.sessionReferences(),
                ),
            ),
        )
        requireCurrent(current)
        foldCreated(result, target)
        return result.session
    }

    suspend fun createIdleMemberSession(
        projectId: String,
        memberId: String,
        backendId: NativeBackendId? = null,
        backendProfileId: String? = null,
        model: String? = null,
        mode: String? = null,
        approval: String? = null,
        agentId: String? = null,
    ): Session {
        val target = api.locator.serverOf(projectId)
        val clientSessionId = newClientId()
        if (target != null) {
            return createLinkedMemberSession(target, memberId, projectId, clientSessionId)
        }
        val current = captureServer(null)
        requireCurrent(current)
        val session = api.forServer(null).createIdleSession(
            projectId = projectId,
            memberId = memberId,
            clientSessionId = clientSessionId,
            backendId = backendId?.takeIf { agentId == null } ?: agentId?.let(AgentIds::builtin),
            agentId = agentId?.takeIf { AgentIds.builtin(it) == null },
            backendProfileId = backendProfileId,
            model = model,
            mode = mode,
            approval = approval,
        )
        requireCurrent(current)
        applySession(session, null, localChange = true)
        return session
    }

    suspend fun createLinkedMemberSession(serverId: String, memberId: String, projectId: String, clientSessionId: String): Session {
        val current = captureServer(serverId)
        requireCurrent(current)
        if (routingOwner != null) {
            val session = routingOwner.createLinkedMemberSession(serverId, memberId, projectId, clientSessionId)
            requireCurrent(current)
            return session
        }
        val peer = peers[serverId] ?: throw CancellationException("Server selection changed")
        val session = peer.createMemberSession(memberId, projectId, clientSessionId) { current() && !unauthenticated.value }
        applySession(session, serverId, localChange = true)
        return session
    }

    private fun foldCreated(result: riffet.shared.NativeSessionCreateResult, target: String?) {
        if (target != null) {
            api.locator.locateOne(result.session.id, target)
            result.project?.let { project ->
                api.locator.locateOne(project.id, target)
                peers[target]?.let { peer ->
                    peer.projectWrites++
                    peer.projects = peer.projects.filterNot { it.id == project.id } + project
                    schedulePeerSave(peer)
                }
            }
        } else {
            result.project?.let { project ->
                projectWrites++
                entryProjects = entryProjects.filterNot { it.id == project.id } + project
                scheduleListSave()
            }
        }
        applySession(result.session, target, localChange = true)
        core.addCreated(result.run)
    }

    /** Folds a member the server answered with (created, pinned, archived) into the list; an archived one leaves it. */
    fun applyTeamMember(member: AgentMember) {
        val held = entryTeamMembers.orEmpty().filterNot { it.id == member.id }
        entryTeamMembers = if (member.archivedAt == null) held + member else held
        publishMerged()
        scheduleListSave()
    }

    fun replaceTeamMembers(members: List<AgentMember>) {
        entryTeamMembers = members.filter { it.archivedAt == null }
        publishMerged()
        scheduleListSave()
    }

    fun removeTeamMember(id: String) {
        entryTeamMembers = entryTeamMembers?.filterNot { it.id == id }
        publishMerged()
        scheduleListSave()
    }

    /** Imports a provider conversation and folds the session, and the project it may have created, into the list. */
    suspend fun importExternalSession(backendId: String, backendProfileId: String, nativeSessionId: String, serverId: String? = null): ExternalSessionImport {
        val target = serverId?.takeIf { it.isNotEmpty() }
        val targetApi = api.forServer(target)
        val current = captureServer(target)
        requireCurrent(current)
        val result = targetApi.importExternalSession(backendId, backendProfileId, nativeSessionId)
        requireCurrent(current)
        if (target != null) {
            api.locator.locateOne(result.session.id, target)
            api.locator.locateOne(result.session.projectId, target)
            peers[target]?.let { peer ->
                if (peer.projects.none { it.id == result.session.projectId }) {
                    val projectRead = ++peer.projectReads
                    peer.projectWrites++
                    val projects = runCatching { targetApi.projects() }.getOrNull()
                    if (projects != null) {
                        peer.projectApplied = maxOf(peer.projectApplied, projectRead)
                        peer.projects = projects
                    }
                }
            }
        } else if (entryProjects.none { it.id == result.session.projectId }) {
            val projectRead = ++projectReads
            projectWrites++
            val projects = runCatching { api.projects() }.getOrNull()
            if (projects != null) {
                projectApplied = maxOf(projectApplied, projectRead)
                entryProjects = projects
            }
        }
        requireCurrent(current)
        applySession(result.session, target, localChange = true)
        return result
    }

    suspend fun releaseTerminalHold(id: String, force: Boolean): Session {
        val owner = api.locator.serverOf(id)
        val current = captureTarget(id)
        val session = api.forServer(owner).releaseTerminalHold(id, force)
        requireCurrent(current)
        if (session.id == id) applySession(session, owner, localChange = true)
        return session
    }

    suspend fun createPreparedSession(body: NativeSessionCreateInput, serverId: String? = null): Session {
        val target = serverId?.takeIf { it.isNotEmpty() } ?: body.projectId?.let(api.locator::serverOf)
        val current = captureServer(target)
        requireCurrent(current)
        val result = api.forServer(target).createSessionReceipt(body)
        requireCurrent(current)
        check(result.session.id == body.clientSessionId && result.run.sessionId == result.session.id &&
            result.run.commandId == body.initialMessage?.commandId &&
            (body.projectless != true || result.project?.id == result.session.projectId)
        ) { riffet.i18n.L10n.uiText("composer.error.unknownResult") }
        foldCreated(result, target)
        return result.session
    }

    fun cancelPrefetch() {
        prefetchJob?.cancel()
    }

    /** [SessionStore.clear]'s share: no prefetch outlives it, and the next read has nothing to compare. */
    fun clear() {
        lifetime = Any()
        reads.cancel()
        refreshJob?.cancel()
        refreshJob = null
        projectRefreshJob?.cancel()
        projectRefreshJob = null
        projectReads++
        projectsRevision = null
        projectsRevisionLoaded = false
        workItems.cancelRead()
        serversRefreshJob?.cancel()
        serversRefreshJob = null
        for (peer in peers.values) {
            peer.retired = true
            peer.reads.cancel()
            peer.workItems.cancelRead()
            peer.refreshJob?.cancel()
            peer.projectRefreshJob?.cancel()
            peer.saveJob?.cancel()
        }
        peers.clear()
        peerSnapshot = emptyMap()
        if (routingOwner == null) api.locator.clear()
        if (_list.value.linkedStatus.isNotEmpty()) publishMerged()
        prefetchJob?.cancel()
        prefetchJob = null
        knownStates = null

    }
}

private const val DELETE_FEATURE = "session-delete-v1"
private val REVISION_PATTERN = Regex("\"revision\"\\s*:\\s*(\\d+)")
private val PROJECTS_PATTERN = Regex("\"projects\"\\s*:\\s*(\\d+)")
private val WORK_ITEMS_PATTERN = Regex("\"workItems\"\\s*:\\s*(\\d+)")
private fun String?.revision(pattern: Regex): Long? =
    this?.let { pattern.find(it)?.groupValues?.get(1)?.toLongOrNull() }

private const val SESSION_DELETED = "SESSION_DELETED"

/** Activity streams in many small steps; one report per second keeps up with a reader without a request per step. */
private const val SEEN_REPORT_DELAY_MS = 1_000L

private fun sessionSortKey(session: Session): String = session.lastActivityAt ?: session.createdAt

private fun isDescendingByActivity(sessions: List<Session>): Boolean {
    for (i in 1 until sessions.size) {
        if (sessionSortKey(sessions[i - 1]) < sessionSortKey(sessions[i])) return false
    }
    return true
}

/**
 * Merges [entry] and [peers] descending by `lastActivityAt ?: createdAt` using an O(N) linear
 * two-way merge whenever inputs are already sorted (the common poll case), falling back to a full
 * sort only when an input is out of order.
 */
private fun mergeSessionsDescending(entry: List<Session>, peers: List<Session>): List<Session> {
    if (entry.isEmpty()) return if (isDescendingByActivity(peers)) peers else peers.sortedByDescending(::sessionSortKey)
    val left = if (isDescendingByActivity(entry)) entry else entry.sortedByDescending(::sessionSortKey)
    val right = if (isDescendingByActivity(peers)) peers else peers.sortedByDescending(::sessionSortKey)
    val out = ArrayList<Session>(left.size + right.size)
    var i = 0
    var j = 0
    while (i < left.size && j < right.size) {
        if (sessionSortKey(left[i]) >= sessionSortKey(right[j])) {
            out.add(left[i++])
        } else {
            out.add(right[j++])
        }
    }
    while (i < left.size) out.add(left[i++])
    while (j < right.size) out.add(right[j++])
    return out
}
