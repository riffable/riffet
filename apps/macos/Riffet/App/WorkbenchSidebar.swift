import AppKit
import Foundation
import RiffetKit

/// The sidebar of a workbench: its rows (grouped by Kotlin's `visibleGroups` / `timeBuckets`), the
/// reader's filters remembered in `UserDefaults`, and the message search merged from this Mac's
/// cached transcripts and the server's index.
@MainActor
@Observable
final class WorkbenchSidebar {
    /// The workbench it belongs to, set once by it: the list, the open conversation and the store.
    @ObservationIgnored weak var workbench: Workbench?

    /// The sidebar's rows, recomputed only when the list or the reader's filters change.
    private(set) var groups: [ProjectGroup] = []
    private(set) var buckets: [TimeBucket] = []
    private(set) var availableTags: [String] = []
    /// Each task's status by its id, for the rows of the conversations that belong to one.
    private(set) var taskStatuses: [String: String] = [:]
    /// Linked server badges for visible sessions and projects, recomputed only when they change.
    private(set) var serverBadges: [String: ServerBadgeInfo] = [:]
    /// How the reader arranged the sidebar (`PROJECT` or `TIME`).
    var layout: String = UserDefaults.standard.string(forKey: "riffet.sidebar-layout") ?? "TIME" {
        didSet { UserDefaults.standard.set(layout, forKey: "riffet.sidebar-layout"); rebuild() }
    }

    /// Picks the arrangement of the sidebar.
    func choose(layout: String) { self.layout = layout }

    /// 按标签页顺序: the pinned conversations in the tab bar's order rather than newest pin first.
    var pinsInTabOrder: Bool = UserDefaults.standard.string(forKey: "riffet.sidebar-sort") == "tabs" {
        didSet { UserDefaults.standard.set(pinsInTabOrder ? "tabs" : nil, forKey: "riffet.sidebar-sort"); rebuild() }
    }

    /// Without tabs there is no tab order to follow.
    var tabsShown: Bool {
        SessionTabsPreferences.shared.style == .titleBar
    }
    var showArchived: Bool = UserDefaults.standard.bool(forKey: "riffet.show-archived") {
        didSet { UserDefaults.standard.set(showArchived, forKey: "riffet.show-archived"); rebuild() }
    }
    /// Only what finished while nobody looked (`isDoneUnseen`), and the conversation on screen.
    var unreadOnly = false {
        didSet { rebuild() }
    }
    /// Only conversations with an open turn (`isActiveSession`), and the conversation on screen.
    var activeOnly = false {
        didSet { rebuild() }
    }
    /// Only sessions carrying this tag are listed; empty lists everything.
    var tag = "" {
        didSet { rebuild() }
    }
    private static let serverFilterKey = "riffet.sidebar-server-filter"
    /// Stored server scope (`"relevant"`, `"all"`, `"local"`, or a peer server's id).
    private var storedServerFilter: String = UserDefaults.standard.string(forKey: "riffet.sidebar-server-filter") ?? "relevant"
    /// Linked peers the workbench can operate (web `useSidebarSessions`'s `peerServers`).
    var peerServers: [ServerInfo] {
        guard let workbench else { return [] }
        return workbench.servers.filter { !$0.isSelf && $0.outbound && $0.compatible }
    }
    var hasLinkedServers: Bool { !peerServers.isEmpty }
    /// Active server scope: `"relevant"` (default, entry + remote started here), `"all"`, `"local"`, or a peer's `id`.
    var serverFilter: String {
        get {
            let peers = peerServers
            guard !peers.isEmpty else { return "relevant" }
            if storedServerFilter == "all" || storedServerFilter == "local" || peers.contains(where: { $0.id == storedServerFilter }) {
                return storedServerFilter
            }
            return "relevant"
        }
        set {
            storedServerFilter = newValue
            UserDefaults.standard.set(newValue == "relevant" ? nil : newValue, forKey: Self.serverFilterKey)
            rebuild()
        }
    }
    var serverFiltered: Bool { hasLinkedServers && serverFilter != "relevant" }
    /// Inline sidebar filter bar state, kept separate from the ⌘K palette's `query`.
    var inlineFilterOpen = false
    /// Projects the reader collapsed despite `forceOpen` during the current inline filter query.
    var filterCollapsed: Set<String> = []
    var inlineQuery = "" {
        didSet {
            if inlineQuery != oldValue {
                if inlineQuery.trimmingCharacters(in: .whitespacesAndNewlines) != oldValue.trimmingCharacters(in: .whitespacesAndNewlines) {
                    filterCollapsed.removeAll()
                }
                rebuild()
            }
        }
    }
    var inlineNeedle: String { inlineQuery.trimmingCharacters(in: .whitespacesAndNewlines) }
    var hasActiveFilters: Bool { serverFiltered || activeOnly || unreadOnly || showArchived || !tag.isEmpty }
    var query = "" {
        didSet { if query != oldValue { clearMessageHits() } }
    }
    enum SearchMode: Hashable, CaseIterable {
        case title
        case content

        /// The label shown beside the search field, and the value the result cache keys on.
        var rawValue: String {
            switch self {
            case .title: String(localized: "标题")
            case .content: String(localized: "内容")
            }
        }
    }
    var searchMode: SearchMode = .title {
        didSet { if searchMode != oldValue { clearMessageHits() } }
    }
    /// A fixed conversation scope; nil searches every conversation.
    var searchSessionId: String? {
        didSet { if searchSessionId != oldValue { clearMessageHits() } }
    }
    var searchingContent: Bool { searchMode == .content && !searchingCommands && !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// The query starts with `>`: the palette lists commands only.
    var searchingCommands: Bool { query.hasPrefix(">") }
    var searchKey: String { "\(searchMode.rawValue)\u{0}\(searchSessionId ?? "")\u{0}\(query)" }
    /// Projects whose long history the reader unfolded past the first few conversations.
    var expandedProjects: Set<String> = []
    /// How the palette opens: on titles (⌘K), on message content (⇧⌘F, optionally prefilled), or on commands (⇧⌘P).
    enum SearchOpening: Equatable { case titles, content, contentQuery(String), commands }
    /// Opens the workbench palette, including while the sidebar is hidden.
    var searchRequested: SearchOpening?

    /// Opens the ⌘K palette directly on message content prefilled with [text].
    func openContentSearch(_ text: String) {
        let needle = text.trimmingCharacters(in: .whitespacesAndNewlines)
        searchRequested = needle.isEmpty ? .content : .contentQuery(needle)
    }
    /// Opens the terminal-session picker, on [projectId]'s conversations or on all of them.
    struct ImportRequest: Equatable { var projectId: String? }
    var importRequested: ImportRequest?
    /// The row tag a click just picked, drawn selected until its page or conversation opens on the next frame.
    var picked: String?

    /// The sidebar's message results: this Mac's cached transcripts and the server's index, merged.
    private var storedMessageHits: [MessageHitRow] = []
    private var resultKey = ""
    var messageHits: [MessageHitRow] { resultKey == searchKey ? storedMessageHits : [] }
    /// The server still has conversations to index; its results may grow while the query stays.
    private var indexPending = false
    var messageSearchPending: Bool { searchingContent && (resultKey != searchKey || indexPending) }
    private(set) var messageSearchError: String?
    @ObservationIgnored private var localHits: [IndexHit] = []
    @ObservationIgnored private var serverHits: [MessageSearchHit] = []
    /// The query [serverHits] answer; hits for another query are not shown.
    @ObservationIgnored private var serverQuery = ""
    @ObservationIgnored private var pending = false
    @ObservationIgnored private var lastSelectedSidebarProjectId: String?

    static let projectLimit = 5


    private var list: SessionListState? { workbench?.list }

    private var openSessionId: String? {
        guard let workbench, !workbench.showingHome, workbench.page == nil, workbench.attemptGroupSelection == nil else { return nil }
        return workbench.selected?.id
    }

    /// Several list frames can land in one turn of the main loop; the sidebar regroups once.
    func schedule() {
        guard !pending else { return }
        pending = true
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.pending = false
                self.rebuild()
            }
        }
    }

    private func scopeSpec(for filter: String) -> (ServerScopeKind, String?) {
        switch filter {
        case "all": (.all, nil)
        case "local": (.local, nil)
        case "relevant": (.relevant, nil)
        default: (.peer, filter)
        }
    }

    /// The sidebar group id of the project currently selected on Home or in the open conversation.
    private var selectedSidebarProjectId: String? {
        guard let workbench, let rawId = workbench.currentProjectId else { return nil }
        var current = workbench.project(rawId)
        var visited: Set<String> = []
        while let project = current, let originId = project.worktree?.originProjectId, visited.insert(project.id).inserted {
            guard let origin = workbench.project(originId) else { break }
            current = origin
        }
        return current?.id
    }

    private var selectedProjectScopeChanged: Bool {
        layout == "PROJECT"
            && serverFilter == "relevant"
            && list?.hasObjectServers() == true
            && selectedSidebarProjectId != lastSelectedSidebarProjectId
    }

    /// Call visibility, server scope and the unread/active filters depend on the currently open conversation.
    func openSessionChanged(previous: Session? = nil) {
        let outOfScopeChange: Bool = {
            guard let list, list.hasObjectServers(), serverFilter != "all" else { return false }
            let (scope, peerId) = scopeSpec(for: serverFilter)
            if let previous, !HomeServersKt.inServerScope(session: previous, scope: scope, peerId: peerId, list: list) { return true }
            if let current = workbench?.selected, !HomeServersKt.inServerScope(session: current, scope: scope, peerId: peerId, list: list) { return true }
            return false
        }()
        if unreadOnly || activeOnly || outOfScopeChange || selectedProjectScopeChanged || previous?.origin?.kind == "call" || workbench?.selected?.origin?.kind == "call" {
            schedule()
        }
    }

    /// Project layout under `relevant` keeps the currently selected empty remote project visible.
    func selectedProjectChanged() {
        if selectedProjectScopeChanged { schedule() }
    }

    private func rebuild() {
        guard let list else { return }
        let projects = list.projects.filter { !$0.isBuiltInQuickChat && !$0.isAssistant }
        let statuses = Dictionary((list.workItems ?? []).map { ($0.id, $0.status) }, uniquingKeysWith: { first, _ in first })
        if statuses != taskStatuses { taskStatuses = statuses }
        let open = openSessionId
        let activeFilter = serverFilter
        let (scope, peerId) = scopeSpec(for: activeFilter)
        let unlisted = SidebarModelKt.unlistedSessionIds(sessions: list.sessions, openSessionId: open, projects: list.projects)
        let assistantProjects = Set(list.projects.filter(\.isAssistant).map(\.id))
        let listed = list.sessions.filter {
            $0.backendId != .chat
                && $0.agentMemberId == nil
                && !assistantProjects.contains($0.projectId)
                && !unlisted.contains($0.id)
                && ($0.id == open || activeFilter == "all" || HomeServersKt.inServerScope(session: $0, scope: scope, peerId: peerId, list: list))
        }
        let tags = Set(listed.lazy.filter { $0.archivedAt == nil }.flatMap(\.tags)).sorted()
        if tags != availableTags { availableTags = tags }
        let sessions = listed.filter {
            (tag.isEmpty || $0.tags.contains(tag))
                && (!unreadOnly || $0.id == open || SidebarModelKt.isDoneUnseen(session: $0))
                && (!activeOnly || $0.id == open || SidebarModelKt.isActiveSession(session: $0))
        }
        if layout == "TIME" {
            let dayStart = Int64(Calendar.current.startOfDay(for: .now).timeIntervalSince1970 * 1000)
            buckets = timeBuckets(projects: projects, sessions: sessions, query: inlineQuery, showArchived: showArchived, dayStartMillis: dayStart)
        } else {
            let groups = visibleGroups(projects: projects, sessions: sessions, query: inlineQuery, showArchived: showArchived)
            let keepEmpty = tag.isEmpty && !unreadOnly && !activeOnly && inlineNeedle.isEmpty
            let selectedProjectId = selectedSidebarProjectId
            lastSelectedSidebarProjectId = selectedProjectId
            self.groups = groups.filter { group in
                if !group.sessions.isEmpty { return true }
                guard keepEmpty, group.project.system == nil else { return false }
                if activeFilter == "all" { return true }
                let ownerServer = list.serverOf(objectId: group.project.id)
                if activeFilter == "local" { return ownerServer.isEmpty }
                if activeFilter == "relevant" { return ownerServer.isEmpty || group.project.id == selectedProjectId }
                return ownerServer == activeFilter
            }
        }
        var badges: [String: ServerBadgeInfo] = [:]
        if list.hasObjectServers() {
            for session in sessions {
                if let badge = HomeServersKt.serverBadgeFor(objectId: session.id, list: list) {
                    badges[session.id] = badge
                }
            }
            if layout == "PROJECT" {
                for group in groups {
                    if let badge = HomeServersKt.serverBadgeFor(objectId: group.project.id, list: list) {
                        badges[group.project.id] = badge
                    }
                }
            }
        }
        if badges != serverBadges { serverBadges = badges }
        if pinsInTabOrder, tabsShown { orderPinsAsTabs() }
    }

    /// Puts the pinned conversations at the head of each list in the tab bar's pinned order.
    private func orderPinsAsTabs() {
        func ordered(_ sessions: [Session]) -> [Session] {
            let pinned = sessions.prefix { $0.pinnedAt != nil }
            guard pinned.count > 1 else { return sessions }
            return pinned.sorted(by: SessionTabs.pinsBefore) + sessions.dropFirst(pinned.count)
        }
        groups = groups.map { ProjectGroup(project: $0.project, sessions: ordered($0.sessions), forceOpen: $0.forceOpen) }
        buckets = buckets.map { TimeBucket(label: $0.label, sessions: ordered($0.sessions)) }
    }

    /// Draws the row [id] (a conversation, or `page:<name>`) selected at once and opens it on the
    /// next frame: opening holds the main thread for a while, and the click should show first. A
    /// later pick wins.
    func pick(_ id: String) {
        picked = id
        AfterNextFrame.run(in: NSApp.keyWindow?.contentView) { [weak self] in
            guard let self, let workbench = self.workbench, self.picked == id else { return }
            self.picked = nil
            if id.hasPrefix("page:") {
                if let page = WorkbenchPage(rawValue: String(id.dropFirst(5))) { workbench.show(page) } else { workbench.page = nil }
                return
            }
            if id.hasPrefix("member:") {
                if let member = workbench.teamMembers?.first(where: { $0.id == String(id.dropFirst(7)) }) { workbench.openMember(member) }
            } else {
                workbench.open(sessionId: id)
            }
            // A click leaves the keyboard where it was; ↩ in the list hands it to the composer.
        }
    }

    /// The rows of the sidebar in the order it shows them.
    var order: [Session] {
        layout == "TIME" ? buckets.flatMap(\.sessions) : groups.flatMap(\.sessions)
    }

    /// The conversations of [group] the sidebar lists: the pinned and active ones and the first few
    /// others, all of them once unfolded, and the open one wherever it is.
    func slice(for group: ProjectGroup) -> (sessions: [Session], hiddenCount: Int, canCollapse: Bool) {
        let all = group.sessions
        if !inlineNeedle.isEmpty {
            return (all, 0, false)
        }
        let activeOrPinned = all.prefix { $0.pinnedAt != nil || $0.state.isActive }.count
        let limit = max(Self.projectLimit, activeOrPinned)
        if group.forceOpen || all.count <= limit {
            return (all, 0, false)
        }
        if expandedProjects.contains(group.project.id) {
            return (all, 0, true)
        }
        var visible = Array(all.prefix(limit))
        if let workbench, !workbench.showingHome, let selectedId = workbench.selected?.id,
           let selected = all.first(where: { $0.id == selectedId }),
           !visible.contains(where: { $0.id == selected.id }) {
            visible.append(selected)
        }
        return (visible, all.count - visible.count, false)
    }

    static let collapsedProjectsKey = "riffet.collapsed-projects"

    /// Whether [group] shows its conversations: filter-forced groups track temporary folds separately
    /// from the persisted collapsed set.
    func isExpanded(_ group: ProjectGroup, collapsedIds: Set<String>) -> Bool {
        group.forceOpen ? !filterCollapsed.contains(group.project.id) : !collapsedIds.contains(group.project.id)
    }

    /// The conversations the sidebar shows, top to bottom: folded projects and the hidden tail of
    /// long ones left out.
    var visibleOrder: [Session] {
        if layout == "TIME" { return buckets.flatMap(\.sessions) }
        let collapsedSet = Set((UserDefaults.standard.string(forKey: Self.collapsedProjectsKey) ?? "").split(separator: ",").map(String.init))
        return groups.flatMap { group in
            isExpanded(group, collapsedIds: collapsedSet) ? slice(for: group).sessions : []
        }
    }

    /// The project with the most recent activity: the first group of the unfiltered project ordering.
    var recentProjectId: String? {
        guard let list else { return nil }
        let projects = list.projects.filter { !$0.isBuiltInQuickChat && !$0.isAssistant }
        return visibleGroups(projects: projects, sessions: list.sessions, query: "", showArchived: false).first?.project.id
            ?? workbench?.projects.first?.id
    }

    // MARK: Message search

    private func clearMessageHits() {
        localHits = []
        serverHits = []
        serverQuery = ""
        indexPending = false
        messageSearchError = nil
        storedMessageHits = []
        resultKey = ""
    }

    func search(_ query: String) async {
        let key = searchKey
        let sessionId = searchSessionId
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard searchMode == .content, !needle.isEmpty, !searchingCommands else {
            clearMessageHits()
            return
        }
        // The cache answers at once; the server's index follows and adds what was never cached here.
        clearMessageHits()
        let cached = (try? await workbench?.store.searchMessages(query: query, sessionId: sessionId)) ?? []
        guard !Task.isCancelled, searchKey == key else { return }
        localHits = cached
        resultKey = key
        indexPending = true
        mergeMessageHits(for: needle)
        await searchServer(needle, sessionId: sessionId, key: key)
    }

    /// Asks the server, again while it still has conversations to index (each answer indexes a few
    /// more; the cap only stops a persistent condition from turning the search box into a polling
    /// loop). The caller's task is cancelled when the query changes. Failed remote reads keep the
    /// cached hits, with a visible scope and retry instead of pretending the search was complete.
    private func searchServer(_ needle: String, sessionId: String?, key: String) async {
        guard let api = workbench?.host.api else {
            indexPending = false
            messageSearchError = String(localized: "服务器未连接")
            return
        }
        var refills = 0
        while !Task.isCancelled {
            let result: MessageSearchResult
            do { result = try await api.searchMessages(query: needle, limit: Int32(MessageHits.limit), sessionId: sessionId) }
            catch is CancellationError { return }
            catch {
                guard !Task.isCancelled, searchKey == key else { return }
                indexPending = false
                messageSearchError = error.riffetMessage
                return
            }
            guard !Task.isCancelled, searchKey == key else { return }
            serverHits = result.hits
            serverQuery = needle
            indexPending = result.pending > 0
            mergeMessageHits(for: needle)
            guard result.pending > 0, refills < 20 else { return }
            refills += 1
            try? await Task.sleep(for: .milliseconds(600))
        }
    }

    private func mergeMessageHits(for needle: String) {
        let merged = MessageHits.merge(local: localHits, remote: serverQuery == needle ? serverHits : [], query: needle)
        if merged != storedMessageHits { storedMessageHits = merged }
    }
}
