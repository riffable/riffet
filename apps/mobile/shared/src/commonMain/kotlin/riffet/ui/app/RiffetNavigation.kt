package riffet.ui.app

import riffet.ui.page.PageBackDispatcher
import riffet.ui.page.PageBackTarget
import riffet.ui.page.PageEntry
import riffet.ui.page.PageStack

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import riffet.contracts.AgentMember
import riffet.contracts.Session
import riffet.shared.memberOf
import riffet.shared.memberSessions
import riffet.ui.state.SessionListPresentation
import riffet.ui.state.SessionStore
import riffet.ui.timeline.platformNowMillis
import riffet.ui.composer.ComposerDrafts
import riffet.ui.session.SubagentTarget

/** The workbench plus the actual history of pages opened over it. */
@Stable
class RiffetNavigation {
    internal val pages = PageStack<RiffetPage>(RiffetPage.Workbench)
    internal val backDispatcher = PageBackDispatcher()
    /** True stack of conversations opened over the tabs (mobile.md §1.3). Top is [session]. */
    internal val sessionStack = mutableStateListOf<Session>()
    val session: Session?
        get() = sessionStack.lastOrNull()
    /** 新建任务's project; null lets it pick the last-used one. */
    var projectId: String? by mutableStateOf(null)
        internal set
    /** The drawer's project scope over 任务 (a sidebar group id); null is every project. */
    var scope: String? by mutableStateOf(null)
        internal set
    /** The bottom bar's destination under any open session; restored from the device on first composition. */
    private var selectedTab by mutableStateOf(HomeTab.TASKS)
    internal var linkDraft by mutableStateOf<ComposerDrafts?>(null)
    var tab: HomeTab
        get() = selectedTab
        internal set(value) {
            if (value != HomeTab.NEW_SESSION) linkDraft = null
            if (value != selectedTab && requested is FavoriteRequest) requested = null
            selectedTab = value
        }
    internal var tabRestored = false
    var drawerOpen: Boolean by mutableStateOf(false)
        internal set
    /** The drawer's owner header asked for the 设置 tab's owner page; the tab clears it once pushed. */
    internal var ownerPageRequested: Boolean by mutableStateOf(false)
    var detailsOpen: Boolean by mutableStateOf(false)
        internal set

    var statsOpen: Boolean
        get() = pages.contains { it == RiffetPage.Stats }
        internal set(value) = setPage(RiffetPage.Stats, value)
    var downloadsOpen: Boolean
        get() = pages.contains { it == RiffetPage.Downloads }
        internal set(value) = setPage(RiffetPage.Downloads, value)
    /** The assistant's 能力: the extensions page scoped to it. */
    var abilitiesOpen: Boolean
        get() = pages.contains { it == RiffetPage.Abilities }
        internal set(value) = setPage(RiffetPage.Abilities, value)
    /** The project the 能力 page is scoped to; null is the assistant's. */
    internal var abilitiesProject: String? by mutableStateOf(null)
    /** 插件中心, opened from the drawer over the workbench. */
    var pluginsOpen: Boolean
        get() = pages.contains { it == RiffetPage.Plugins }
        internal set(value) = setPage(RiffetPage.Plugins, value)
    /** 收件箱全页, opened from the left drawer over the workbench. */
    var inboxOpen: Boolean
        get() = pages.contains { it == RiffetPage.Inbox }
        internal set(value) = setPage(RiffetPage.Inbox, value)
    /** The 团队 tab's page over the tabs: the new-member form. */
    internal var teamPage: TeamPage? by mutableStateOf(null)
    var pairingRequested: Boolean
        get() = pages.contains { it == RiffetPage.Pairing }
        internal set(value) = setPage(RiffetPage.Pairing, value)
    internal fun openPanel(panel: ProjectPanel, projectId: String, sessionId: String, file: FileTarget? = null) {
        val current = pages.current as? RiffetPage.Panel
        if (current == null || current.panel != panel || current.projectId != projectId || current.sessionId != sessionId || current.file != file) {
            pages.push(RiffetPage.Panel(panel, projectId, sessionId, file))
        }
    }

    internal fun openFiles(session: Session, path: String? = null, line: Int? = null, visualization: Boolean = false) {
        val target = path?.let { FileTarget(it, line, visualization) }
        openPanel(ProjectPanel.FILES, session.projectId, session.id, target)
    }

    internal fun openGit(session: Session) {
        openPanel(ProjectPanel.GIT, session.projectId, session.id)
    }
    internal var subagent: SubagentTarget?
        get() = pages.entries.mapNotNull { (it.route as? RiffetPage.Subagent)?.target }.lastOrNull()
        set(value) {
            if (value == null) pages.removeFrom { it is RiffetPage.Subagent }
            else if ((pages.current as? RiffetPage.Subagent)?.target != value) pages.push(RiffetPage.Subagent(value))
        }
    internal var terminal: TerminalTarget?
        get() = pages.entries.mapNotNull { (it.route as? RiffetPage.Terminal)?.target }.lastOrNull()
        set(value) {
            if (value == null) pages.removeFrom { it is RiffetPage.Terminal }
            else if ((pages.current as? RiffetPage.Terminal)?.target != value) pages.push(RiffetPage.Terminal(value))
        }
    internal var pairingAddress: String? by mutableStateOf(null)
    /** The pairing page opens on the scanner. */
    internal var pairingScan: Boolean by mutableStateOf(false)
    internal val connectionOperation = mutableStateOf<String?>(null)

    fun resetForServer(skipRestore: Boolean = false) {
        close()
        teamPage = null
        pages.reset()
        ownerPageRequested = false
        projectId = null
        scope = null
        pairingAddress = null
        pairingScan = false
        restored = skipRestore
        focus = null
    }

    internal var restored = false
    /** A newer destination supersedes any link waiting for the list or folder waiting for the server. */
    internal var requested: WorkbenchRequest? by mutableStateOf(null)
        private set
    internal var focus: TimelineFocus? by mutableStateOf(null)
    var backSwipe: BackSwipe? by mutableStateOf(null)
        private set
    private var fallbackBack: (() -> Unit)? = null

    val canGoBack: Boolean get() = backDispatcher.canGoBack || pages.canPop || detailsOpen || drawerOpen || session != null || teamPage != null

    /** A cold link can already name a conversation in the installed list. There is
     * no previous tab to animate away from. Unresolved and team routes stay pending. */
    fun openInitialSession(store: SessionStore) {
        val request = requested as? SessionRequest ?: return
        if (tabRestored || restored || session != null || pages.canPop || store.unauthenticated.value) return
        val prepared = store.listPresentation.value
        openRequestedSession(request, prepared, switchMember = null) { target ->
            tabRestored = true
            open(target)
            store.select(target)
        }
    }

    /** Cold entry and foreground links share the same target, back destination and focus.
     * Only a mounted workbench can select a member on the Team tab. */
    internal fun openRequestedSession(
        request: SessionRequest,
        prepared: SessionListPresentation,
        switchMember: ((AgentMember, String?) -> Unit)?,
        openSession: (Session) -> Unit,
    ) {
        if (request !== requested) return
        val target = prepared.sessionById(request.sessionId) ?: return
        val list = prepared.list
        val member = list.teamMembers?.let { memberOf(target, list.projects, it) }
        if (switchMember == null && member != null) return
        requested = null
        restored = true
        statsOpen = false
        downloadsOpen = false
        pluginsOpen = false
        inboxOpen = false
        pairingRequested = false
        if (member != null && memberSessions(member, list.sessions).any { it.id == target.id }) {
            close()
            teamPage = null
            switchMember?.invoke(member, target.id)
            tab = HomeTab.ASSISTANT
        } else {
            tab = if (member == null) HomeTab.TASKS else HomeTab.ASSISTANT
            openSession(target)
        }
        focus = request.sequence?.let { TimelineFocus(target.id, it, platformNowMillis()) }
    }

    /** Opens the pairing page, with [address] filled in or straight on the scanner. */
    internal fun requestPairing(address: String? = null, scan: Boolean = false) {
        requested = null
        pairingAddress = address
        pairingScan = scan
        pairingRequested = true
    }

    /** Reserve the intent before awaiting the store. Only the latest intent can claim its destination. */
    fun reserveLaunch(): (signedOut: Boolean) -> Boolean {
        val launch = LaunchRequest()
        requested = launch
        return { signedOut -> consume(launch) && !signedOut }
    }

    private fun consume(request: WorkbenchRequest): Boolean {
        if (requested !== request) return false
        requested = null
        return true
    }

    fun request(sessionId: String, sequence: Long? = null) { requested = SessionRequest(sessionId, sequence) }

    /**
     * Whether the open plugin approvals are on screen: one's detail on top, or the 会话 tab's list showing their rows
     * with nothing over it. The host reads it so a new approval is not announced over the page that already shows it.
     */
    val viewingApprovals: Boolean
        get() = pages.current is RiffetPage.PluginApproval ||
            pages.current == RiffetPage.Inbox ||
            (approvalsListed && pages.current == RiffetPage.Workbench && tab == HomeTab.TASKS && session == null)

    /** Set by the session list: its rows include approvals right now (not narrowed away by a scope, search or state). */
    internal var approvalsListed: Boolean by mutableStateOf(false)

    /**
     * Opens one plugin approval over whatever is shown, from its row or from its notification
     * (`PluginApprovalIntentExtras`): the whole text first, its buttons only there (plugin-clients.md §4.5).
     * [serverId] is the linked server it is on, "" for the entry server.
     */
    fun openApproval(serverId: String, pluginId: String, approvalId: String) {
        requested = null
        cancelBackGesture()
        pages.removeFrom { it is RiffetPage.PluginApproval }
        pages.push(RiffetPage.PluginApproval(serverId, "$pluginId/$approvalId"))
    }

    /** Opens 新建任务 with [text] in the composer. */
    fun requestStart(text: String?) {
        requested = StartRequest(text)
    }

    internal fun requestFavorite(): FavoriteRequest =
        FavoriteRequest(pages.entries.last(), projectId).also { requested = it }

    /** The folder write may complete after another visit. Only its original page can use the result. */
    internal fun finishFavorite(request: FavoriteRequest): Boolean =
        consume(request) && pages.entries.last() == request.page && projectId == request.projectId

    /** Opens the 新会话 tab on 新建任务 in [projectId], or the last-used project. */
    fun openStart(projectId: String? = null) {
        close()
        tab = HomeTab.NEW_SESSION
        if (projectId != null) this.projectId = projectId
    }

    internal var visit = 0L
        private set
    /** When the bottom frame of [sessionStack] was drilled down from the Team tab's root session, records that root id for cycle dedup. */
    private var tabRootCallerId: String? = null

    /** Sibling switch (from list, new session, tablet sidebar, or cross-tab): replaces the session stack with [target]. */
    fun open(target: Session) {
        visit++
        requested = null
        linkDraft = null
        tabRootCallerId = null
        cancelBackGesture()
        pages.popToRoot()
        drawerOpen = false
        detailsOpen = false
        projectId = target.projectId
        sessionStack.clear()
        sessionStack.add(target)
    }

    /** Pushes a conversation directly over [RiffetPage.Inbox] with cycle dedup (mobile.md §1.3). */
    fun openInboxSession(sessionId: String) {
        cancelBackGesture()
        val existing = pages.entries.indexOfLast { (it.route as? RiffetPage.InboxSession)?.sessionId == sessionId }
        if (existing >= 0) {
            while (pages.entries.lastIndex > existing) pages.pop()
            return
        }
        pages.push(RiffetPage.InboxSession(sessionId))
    }

    /**
     * Drill-down from inside a conversation (`agent_call`, session reference, details "Calls", workflow step):
     * pushes [target] onto [sessionStack] while preserving [callerId] underneath (mobile.md §1.3).
     * Deduplicates cycles: jumping to a session already in the stack pops back to it instead of nesting duplicates.
     */
    internal fun pushSession(callerId: String, target: Session): Boolean {
        if (target.id == session?.id) {
            detailsOpen = false
            drawerOpen = false
            return false
        }
        visit++
        requested = null
        linkDraft = null
        cancelBackGesture()
        pages.popToRoot()
        drawerOpen = false
        detailsOpen = false
        projectId = target.projectId
        if (sessionStack.isNotEmpty() && tabRootCallerId == target.id) {
            sessionStack.clear()
            tabRootCallerId = null
            return true
        }
        val existing = sessionStack.indexOfLast { it.id == target.id }
        if (existing >= 0) {
            while (sessionStack.lastIndex > existing) sessionStack.removeAt(sessionStack.lastIndex)
            sessionStack[existing] = target
            return true
        }
        if (sessionStack.isEmpty()) tabRootCallerId = callerId
        sessionStack.add(target)
        return true
    }

    internal fun openCall(callerId: String, target: Session): Boolean = pushSession(callerId, target)

    /** Pops the top conversation and returns the newly exposed conversation (or null when back at the tabs). */
    internal fun backFromSession(tabSessionId: String?, findSession: (String) -> Session?): Session? {
        if (sessionStack.size <= 1) {
            close()
            return null
        }
        visit++
        cancelBackGesture()
        pages.popToRoot()
        drawerOpen = false
        detailsOpen = false
        sessionStack.removeAt(sessionStack.lastIndex)
        val exposed = sessionStack.last()
        val live = findSession(exposed.id) ?: exposed
        sessionStack[sessionStack.lastIndex] = live
        projectId = live.projectId
        return live
    }

    /** Prunes deleted sessions from [sessionStack] without wiping surviving frames (mobile.md §1.3). */
    internal fun pruneSessions(ids: Collection<String>, findSession: (String) -> Session?): Pair<Boolean, Session?> {
        val removed = if (ids is Set<String>) ids else ids.toSet()
        if (sessionStack.isEmpty() || sessionStack.none { it.id in removed }) return false to null
        val topRemoved = sessionStack.last().id in removed
        sessionStack.removeAll { it.id in removed }
        if (tabRootCallerId in removed) tabRootCallerId = null
        if (!topRemoved) return false to null
        if (sessionStack.isEmpty()) {
            close()
            return true to null
        }
        visit++
        cancelBackGesture()
        pages.popToRoot()
        drawerOpen = false
        detailsOpen = false
        val exposed = sessionStack.last()
        val live = findSession(exposed.id) ?: exposed
        sessionStack[sessionStack.lastIndex] = live
        projectId = live.projectId
        return true to live
    }

    /** Leaves the UI visit; the selected session's stream remains open in the store. */
    fun close() {
        visit++
        requested = null
        linkDraft = null
        tabRootCallerId = null
        cancelBackGesture()
        pages.popToRoot()
        drawerOpen = false
        detailsOpen = false
        sessionStack.clear()
    }

    private fun setPage(page: RiffetPage, open: Boolean) {
        if (open && !pages.contains { it == page }) pages.push(page)
        if (!open) pages.removeFrom { it == page }
    }

    fun beginBackGesture() {
        fallbackBack = null
        if (!backDispatcher.canGoBack) {
            val visit = pages.entries.last().id
            val sessionId = session?.id
            val drawers = drawerOpen to detailsOpen
            fallbackBack = {
                if (!backDispatcher.canGoBack && pages.entries.last().id == visit && session?.id == sessionId && drawers == (drawerOpen to detailsOpen)) {
                    if (!backFromOverlay()) {
                        if (sessionStack.size > 1) sessionStack.removeAt(sessionStack.lastIndex) else close()
                    }
                }
            }
        }
        backDispatcher.begin()
    }
    fun updateBackGesture(progress: Float, fromLeft: Boolean) {
        backSwipe = BackSwipe(progress, fromLeft)
        backDispatcher.progress(progress, fromLeft)
    }
    /** Covered drawers and other transient layers cannot preview another target's gesture. */
    internal fun backSwipeFor(target: PageBackTarget): BackSwipe? =
        backSwipe?.takeIf { backDispatcher.isGestureTarget(target) }
    fun cancelBackGesture() { backDispatcher.cancel(); fallbackBack = null; backSwipe = null }
    fun finishBackGesture() {
        backDispatcher.finish()
        val fallback = fallbackBack
        fallbackBack = null
        fallback?.invoke()
        backSwipe = null
    }
    fun backFromOverlay(): Boolean = when {
        pages.canPop -> pages.pop()
        detailsOpen -> { detailsOpen = false; true }
        drawerOpen -> { drawerOpen = false; true }
        else -> false
    }
}

/** The full-screen project panels a session can open. */
internal enum class ProjectPanel { GIT, FILES }

/** Request identity distinguishes repeated opens of the same target. */
internal sealed interface WorkbenchRequest
internal class LaunchRequest : WorkbenchRequest
internal class SessionRequest(val sessionId: String, val sequence: Long?) : WorkbenchRequest
internal class StartRequest(val text: String?) : WorkbenchRequest
internal class FavoriteRequest(val page: PageEntry<RiffetPage>, val projectId: String?) : WorkbenchRequest

/** [token] tells two requests for the same event apart, so the second one scrolls again. */
internal data class TimelineFocus(val sessionId: String, val sequence: Long, val token: Long)

internal data class FileTarget(val path: String, val line: Int?, val visualization: Boolean = false)

internal data class TerminalTarget(val id: String, val title: String)

/** History routes carry the intent of that visit, e.g. which file opened over a subagent. */
internal sealed interface RiffetPage {
    data object Workbench : RiffetPage
    data object Pairing : RiffetPage
    data object Stats : RiffetPage
    data object ReleaseNotes : RiffetPage
    data object Downloads : RiffetPage
    data class EditMember(val member: AgentMember) : RiffetPage
    data object Abilities : RiffetPage
    data object Plugins : RiffetPage
    data object Inbox : RiffetPage
    /** One conversation pushed directly over [Inbox] so swipe-back and Back reveal Inbox seamlessly. */
    data class InboxSession(val sessionId: String) : RiffetPage
    data class Panel(
        val panel: ProjectPanel,
        val projectId: String,
        val sessionId: String,
        val file: FileTarget? = null,
    ) : RiffetPage
    data class Subagent(val target: SubagentTarget) : RiffetPage
    data class Terminal(val target: TerminalTarget) : RiffetPage
    data class AgentSettings(val session: Session, val launchOnly: Boolean) : RiffetPage
    data class PluginUsage(
        val details: riffet.contracts.AccountUsageDetails,
        val owner: riffet.shared.RiffetApi,
        val depth: Int = if (details.path == null) 0 else 1,
        val key: String? = null,
        val main: Boolean = false,
        val onChanged: (riffet.contracts.AccountUsageInvalidation) -> Unit,
    ) : RiffetPage
    /** One plugin approval, on [serverId] ("" for the entry server), by `pluginId/id` ([riffet.shared.PluginApproval.key]). */
    data class PluginApproval(val serverId: String, val key: String) : RiffetPage
}

/** What the 团队 tab shows over the tabs: the new-member form. */
internal sealed interface TeamPage {
    data object New : TeamPage
}
