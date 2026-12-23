import SwiftUI
import RiffetKit

enum HomeFilter: String, CaseIterable {
    case all = "全部", running = "进行中", waiting = "待处理", unread = "未读", quickChat = "快速对话", archived = "归档"
    var title: String {
        switch self {
        case .all: String(localized: "全部", bundle: .riffet)
        case .running: String(localized: "运行中", bundle: .riffet)
        case .waiting: String(localized: "待处理", bundle: .riffet)
        case .unread: String(localized: "未读", bundle: .riffet)
        case .quickChat: String(localized: "快速对话", bundle: .riffet)
        case .archived: String(localized: "已归档", bundle: .riffet)
        }
    }
}
/// The list's arrangement, in Android's order and words.
enum HomeGrouping: String, CaseIterable {
    case project = "按项目", time = "按时间"
    var title: String {
        switch self {
        case .project: String(localized: "按项目分组", bundle: .riffet)
        case .time: String(localized: "按时间平铺", bundle: .riffet)
        }
    }
}

struct SessionHomeView: View {
    let workbench: Workbench
    var scrollToTop = 0
    /// The session open beside the list on a wide window.
    var openSessionID: String?
    let onOpen: RouteAction
    let sidebar: Bool
    /// False while another bottom tab covers this page: pauses background list projection rebuilds until shown.
    var isTabVisible: Bool = true
    let onOpenInbox: (() -> Void)?
    let onNewSessionInProject: ((String) -> Void)?
    @FocusState private var sidebarSearchFocused: Bool
    @State private var sidebarSearching = false
    @Environment(\.padScene) private var padScene
    @Environment(\.padLayout) private var padLayout
    @State private var query = ""
    @State private var scope: String?
    @State private var filter: HomeFilter
    @State private var grouping: HomeGrouping
    @State private var collapsedProjects: Set<String>
    @State private var filterCollapsed: Set<String> = []
    @State private var tag: String?
    @State private var showingProjects = false
    @State private var scopeCache = ScopeEntriesCache()
    @State private var statsCache = HomeStatsCache()
    @State private var projectIndex = SessionProjectIndex()
    @State private var listProjection = SessionListProjectionCache()
    @State private var showingServers = false
    @State private var serverScope: ServerScopeKind = .relevant
    @State private var serverScopePeerID: String?
    @State private var renaming: Session?
    @State private var title = ""
    @State private var tagging: Session?
    @State private var tags = ""
    @State private var order = SessionOrder()
    @State private var rowActions = SessionRowActions()
    @State private var statusShown = false
    @State private var showingCachedSearch = false
    @State private var messageSearch: CachedMessageSearch?
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    private static let topID = "tasks.top"
    private var preferenceKey: String { "riffet.ios.\(workbench.baseURL.absoluteString).home." }
    private var presentation: SessionListPresentation { workbench.homeListPresentation }
    private var list: SessionListState { presentation.list }

    init(workbench: Workbench, scrollToTop: Int = 0, openSessionID: String? = nil, onOpen: RouteAction, sidebar: Bool = false, isTabVisible: Bool = true, onOpenInbox: (() -> Void)? = nil, onNewSessionInProject: ((String) -> Void)? = nil) {
        self.workbench = workbench
        self.scrollToTop = scrollToTop
        self.openSessionID = openSessionID
        self.onOpen = onOpen
        self.sidebar = sidebar
        self.isTabVisible = isTabVisible
        self.onOpenInbox = onOpenInbox
        self.onNewSessionInProject = onNewSessionInProject
        let key = "riffet.ios.\(workbench.baseURL.absoluteString).home."
        _scope = State(initialValue: AppStateDefaults.string(forKey: key + "project"))
        _filter = State(initialValue: HomeFilter(rawValue: AppStateDefaults.string(forKey: key + "filter") ?? "") ?? .all)
        _grouping = State(initialValue: HomeGrouping(rawValue: AppStateDefaults.string(forKey: key + "grouping") ?? "") ?? .time)
        _collapsedProjects = State(initialValue: Set(AppStateDefaults.object(forKey: key + "collapsedProjects") as? [String] ?? []))
        _tag = State(initialValue: AppStateDefaults.string(forKey: key + "tag"))
    }
    private var phoneList: Bool { !sidebar && !padLayout.isPad }
    private var peerServers: [ServerInfo] {
        list.servers.filter { !$0.isSelf && $0.outbound && $0.compatible }
    }
    private var effectiveServerScope: ServerScopeKind {
        if peerServers.isEmpty { return .all }
        if serverScope == .peer && !peerServers.contains(where: { $0.id == serverScopePeerID }) { return .relevant }
        return serverScope
    }
    private var effectiveServerPeerID: String? { effectiveServerScope == .peer ? serverScopePeerID : nil }
    private var serverScopeLabel: String? {
        switch effectiveServerScope {
        case .relevant: nil
        case .all: String(localized: "全部服务器", bundle: .riffet)
        case .local: String(localized: "仅本机", bundle: .riffet)
        case .peer: peerServers.first { $0.id == effectiveServerPeerID }?.name
        }
    }
    private var homeStats: HomeStatsCache {
        let snapshot = presentation
        let list = snapshot.list
        let activeScope = effectiveServerScope
        let activePeer = activeScope == .peer ? serverScopePeerID : nil
        let hasPeers = !peerServers.isEmpty
        let locale = L10n.shared.locale
        let useProjection = activeScope == (hasPeers ? .relevant : .all) && snapshot.locale == locale
        let key = HomeStatsCache.Key(list: HeldIdentity(list), scope: activeScope, peerID: activePeer, locale: locale, projected: useProjection, phone: phoneList)
        guard statsCache.key != key else { return statsCache }

        let memberProjects = self.memberProjects
        let unlisted = snapshot.locale.isEmpty
            ? SidebarModelKt.unlistedSessionIds(sessions: list.sessions, openSessionId: nil, projects: list.projects) as NSSet
            : snapshot.defaultUnlistedIds as NSSet
        var tags: Set<String> = []
        var running = 0
        var waiting = 0
        var failed = 0
        for session in list.sessions where !isTeamSession(session, memberProjects) {
            if !unlisted.contains(session.id) {
                tags.formUnion(session.tags)
                if session.state == .failed, needsAttention(session),
                   activeScope == .all || HomeServersKt.inServerScope(session: session, scope: activeScope, peerId: activePeer, list: list) {
                    failed += 1
                }
            }
            guard !useProjection, session.state.isActive, session.archivedAt == nil,
                  activeScope == .all || HomeServersKt.inServerScope(session: session, scope: activeScope, peerId: activePeer, list: list) else { continue }
            running += 1
            if session.state == .waiting { waiting += 1 }
        }
        if useProjection {
            let live = snapshot.defaultProjectContent.live
            running = live.count
            waiting = live.prefix { $0.state == .waiting }.count
        }
        var serverNames: [String: String] = [:]
        if hasPeers {
            for project in list.projects {
                serverNames[project.id] = HomeServersKt.serverBadgeFor(objectId: project.id, list: list)?.label
            }
        }
        statsCache.key = key
        statsCache.runningCount = running
        statsCache.waitingCount = waiting + failed
        statsCache.availableTags = tags.sorted()
        statsCache.projectServerNames = serverNames
        return statsCache
    }
    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var inlineSearchKey: MessageSearchKey? {
        guard phoneList, !trimmedQuery.isEmpty else { return nil }
        return MessageSearchKey(workbench: ObjectIdentifier(workbench), query: trimmedQuery, loaded: list.loaded,
                                project: scope, tag: tag, filter: filter,
                                serverScope: effectiveServerScope.name, peer: effectiveServerPeerID)
    }
    private var inlineSearchResult: CachedMessageSearch? {
        guard let inlineSearchKey, messageSearch?.key == inlineSearchKey else { return nil }
        return messageSearch
    }
    private var activeMessageSearch: MessageSearchKey? { isTabVisible ? inlineSearchKey : nil }

    private func searchCachedMessages(_ key: MessageSearchKey?) async {
        guard let key else { return }
        if let cached = messageSearch, cached.key == key, cached.error == nil { return }
        messageSearch = nil
        do {
            // The local index runs on the store's IO context. The pause matches Android's
            // SessionList, so a quick edit doesn't launch a lookup for every keystroke.
            try await Task.sleep(for: .milliseconds(150))
            let eligible = Set(scopedSessions.map(\.id))
            let hits = try await workbench.store.searchMessagesInSessions(query: key.query, sessionIds: eligible)
            try Task.checkCancellation()
            messageSearch = CachedMessageSearch(key: key, hits: hits)
        } catch where Task.isCancelled {
            return
        } catch {
            messageSearch = CachedMessageSearch(key: key, hits: [], error: error.riffetMessage)
        }
    }

    private func needsAttention(_ session: Session) -> Bool {
        session.state == .waiting || (phoneList && session.state == .failed && session.archivedAt == nil &&
            session.id != openSessionID && SidebarModelKt.isDoneUnseen(session: session))
    }
    private func listedSessions(_ sessions: [Session]) -> [Session] {
        let unlisted = SidebarModelKt.unlistedSessionIds(sessions: list.sessions, openSessionId: openSessionID, projects: list.projects)
        let memberProjects = self.memberProjects
        return sessions.filter { !isTeamSession($0, memberProjects) && !unlisted.contains($0.id) }
    }

    private var scopedSessions: [Session] {
        let liveProjectMap = projectIndex.resolved(in: list, showArchived: false)
        let activeProjectMap = filter == .archived ? projectIndex.resolved(in: list, showArchived: true) : liveProjectMap
        let selectedProject = scopedProject
        let projectlessScope = selectedProject?.system == "task-workspace"
        // Quick chats have no project to scope by: 快速对话 lists the live ones, and 已归档 without a
        // project scope adds the archived ones; every other filter leaves them out.
        let chats = chatProject?.id
        let withChats = filter == .quickChat || (filter == .archived && scope == nil)
        let activeScope = effectiveServerScope
        let activePeer = effectiveServerPeerID
        return listedSessions(order.sorted(list)).filter { session in
            let owner = activeProjectMap[session.projectId]
            let matchesScope = scope == nil || owner?.id == scope || session.projectId == scope ||
                (projectlessScope && owner?.system == "task-workspace") || (session.projectId == chats && filter == .quickChat)
            guard (session.id == openSessionID || activeScope == .all || HomeServersKt.inServerScope(session: session, scope: activeScope, peerId: activePeer, list: list)),
                  (session.projectId == chats ? withChats : filter != .quickChat),
                  (session.archivedAt != nil || liveProjectMap[session.projectId] == nil) == (filter == .archived), matchesScope,
                  filter != .running || session.state.isActive,
                  filter != .waiting || needsAttention(session),
                  filter != .unread || session.id == openSessionID || SidebarModelKt.isDoneUnseen(session: session),
                  tag.map({ session.tags.contains($0) }) ?? true else { return false }
            return true
        }
    }
    private func matchingTitles(in sessions: [Session]) -> [Session] {
        let needle = trimmedQuery
        guard !needle.isEmpty else { return sessions }
        let snapshot = presentation
        let owners = projectIndex.resolved(in: snapshot.list, showArchived: filter == .archived)
        return sessions.filter { session in
            let projectName = snapshot.projectNameOf(projectId: session.projectId) ?? ""
            let owner = owners[session.projectId]
            let originName = owner?.id == session.projectId ? "" : owner?.name ?? ""
            return "\(session.title) \(projectName) \(originName) \(session.tags.joined(separator: " "))".localizedCaseInsensitiveContains(needle)
        }
    }
    /// The 项目 scope's projects with what their listed sessions add up to: the list's own groups (Android
    /// `visibleGroups`), so a project's figures are what choosing it shows. Built only while the sheet is open.
    private var scopeEntries: [ProjectScopeEntry] {
        let activeScope = effectiveServerScope
        let activePeer = effectiveServerPeerID
        // The list is a new object for every change: while the sheet is open, an update of something else (a row's
        // state elsewhere, the keyboard) reuses what the last one built.
        let key: [AnyHashable] = [HeldIdentity(list),"\(activeScope)", activePeer, openSessionID, scope]
        if scopeCache.key == key { return scopeCache.entries }
        let scoped = listedSessions(list.sessions).filter {
            $0.id == openSessionID || activeScope == .all ||
                HomeServersKt.inServerScope(session: $0, scope: activeScope, peerId: activePeer, list: list)
        }
        let groups = SidebarModelKt.visibleGroups(projects: list.projects, sessions: scoped, query: "", showArchived: false)
        let entries = ProjectScopeEntry.make(groups: groups, selection: scope)
        scopeCache.key = key
        scopeCache.entries = entries
        return entries
    }
    /// A team member's conversations are in 团队, as in the web sidebar: those it opened, and the older ones in its
    /// own project that carry no member yet.
    private var memberProjects: Set<String> {
        list.teamMembers == nil ? [] : Set(list.projects.filter(\.isAssistant).map(\.id))
    }
    private func isTeamSession(_ session: Session, _ memberProjects: Set<String>) -> Bool {
        session.agentMemberId != nil || memberProjects.contains(session.projectId)
    }
    private var chatProject: Project? { list.projects.first { $0.isQuickChat && $0.archivedAt == nil } }
    private var scopedProject: Project? {
        guard let scope else { return nil }
        return list.projects.first { $0.id == scope } ?? scopeEntries.first { $0.id == scope }?.project
    }
    /// 快速对话 only when the server keeps quick chats.
    private var filters: [HomeFilter] { HomeFilter.allCases.filter { $0 != .quickChat || chatProject != nil } }
    private var scopeIsUnavailable: Bool {
        guard scope != nil else { return false }
        let state = list
        // A missing project in the device copy or a failed read is not an authoritative removal.
        guard state.loaded, !state.loading, state.cachedAt == nil, state.error == nil else { return false }
        guard let project = scopedProject else { return true }
        return project.archivedAt != nil || (!project.isTaskTarget && project.system != "task-workspace")
    }
    /// Catching up, the server not known to be gone (docs/MOBILE.md「连接状态」).
    private var statusPending: Bool { workbench.listConnection is ConnectionViewSyncing }
    private var connectionStatus: String { String(localized: "同步中", bundle: .riffet) }
    /// Only a server known to be gone, no network, or a read the server refused is worth a notice; a failed
    /// read inside the settle window is not.
    private var listFailure: String? {
        if workbench.listConnection is ConnectionViewNoNetwork || workbench.listConnection is ConnectionViewOffline {
            return ConnectionIndicator.words(workbench.listConnection)
        }
        guard let error = list.error, !list.unreachable else { return nil }
        return AppModel.connectionMessage(error)
    }

    private var defaultContent: SessionListContent? {
        let snapshot = presentation
        guard snapshot.locale == L10n.shared.locale, trimmedQuery.isEmpty, filter == .all, scope == nil, tag == nil,
              effectiveServerScope == (peerServers.isEmpty ? .all : .relevant) else { return nil }
        if grouping == .time {
            let midnight = TimelineClockKt.localDayStart(epochMillis: Int64(Date.now.timeIntervalSince1970 * 1_000))
            guard snapshot.defaultTimeDayStart == midnight else { return nil }
        }
        // The iPad keeps its open row during a scope change, even if it lives on a peer outside the default scope.
        if let openSessionID, let opened = snapshot.sessionById(sessionId: openSessionID),
           !peerServers.isEmpty, !HomeServersKt.inServerScope(session: opened, scope: .relevant, peerId: nil, list: list) { return nil }
        return grouping == .project ? snapshot.defaultProjectContent : snapshot.defaultTimeContent
    }

    private var controlsRevision: Int {
        var hasher = Hasher()
        hasher.combine(filter)
        hasher.combine(scope)
        hasher.combine(tag)
        hasher.combine(effectiveServerScope.name)
        hasher.combine(effectiveServerPeerID)
        hasher.combine(listFailure)
        let stats = homeStats
        hasher.combine(stats.runningCount)
        hasher.combine(stats.waitingCount)
        hasher.combine(workbench.plugins.waitingApprovals)
        hasher.combine(palette.id)
        hasher.combine(colorScheme)
        return hasher.finalize()
    }

    @ViewBuilder private var sessionList: some View {
        let snapshot = presentation
        let fp = SessionListProjectionCache.Fingerprint(
            presentation: HeldIdentity(snapshot),
            filter: filter,
            grouping: grouping,
            scope: scope,
            tag: tag,
            query: trimmedQuery,
            messageSearchReady: inlineSearchResult != nil,
            collapsedProjects: collapsedProjects,
            filterCollapsed: filterCollapsed,
            openSessionID: openSessionID,
            serverScope: effectiveServerScope.name,
            serverPeerID: effectiveServerPeerID,
            approvalKeys: shownApprovals.map { "\($0.serverId)|\($0.approval.key)|\($0.approval.title)" },
            agentIconsVersion: workbench.plugins.agentIconsVersion,
            locale: L10n.shared.locale,
            paletteID: palette.id,
            dark: colorScheme == .dark,
            dynamicType: dynamicTypeSize,
            sidebar: sidebar,
            phone: phoneList
        )
        let token = (!isTabVisible && listProjection.hasSnapshot)
            ? listProjection.token
            : listProjection.resolve(fingerprint: fp) { listItems() }
        let isEmpty = listProjection.items.isEmpty && inlineSearchResult?.error == nil
        let emptyView: AnyView? = isEmpty ? AnyView(
            Group {
                if (list.loading && !list.loaded) || (inlineSearchKey != nil && inlineSearchResult == nil) {
                    TurningArc(color: palette.fg3).frame(width: 20, height: 20)
                } else if !trimmedQuery.isEmpty {
                    ContentUnavailableView.search(text: trimmedQuery)
                } else if filter == .waiting {
                    ContentUnavailableView("没有待处理的请求", systemImage: "checkmark.circle")
                } else {
                    ContentUnavailableView(String(localized: "还没有会话", bundle: .riffet), systemImage: "bubble.left")
                }
            }
            .frame(maxWidth: .infinity).padding(.top, RiffetMetrics.groupGap * 4)
        ) : nil
        let cachedSearch: AnyView? = {
            if let error = inlineSearchResult?.error {
                return AnyView(RiffetNotice(kind: .error, title: String(localized: "无法搜索本机消息", bundle: .riffet), message: error)
                    .padding(.horizontal, RiffetMetrics.pageInset))
            }
            guard !phoneList, !trimmedQuery.isEmpty else { return nil }
            return AnyView(
                Button { showingCachedSearch = true } label: {
                    Label("在已缓存的消息中搜索", systemImage: "text.magnifyingglass").riffetFont(.body).foregroundStyle(palette.fg)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, RiffetMetrics.pageInset).padding(.vertical, RiffetMetrics.groupGap)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            )
        }()

        SessionListCollectionView(
            workbench: workbench,
            presentation: snapshot,
            projectIndex: projectIndex,
            cache: listProjection,
            itemsToken: token,
            controlsRevision: sidebar ? 0 : controlsRevision,
            controlsHeader: sidebar ? nil : AnyView(controlsHeader.environment(\.palette, palette)),
            emptyContent: emptyView,
            cachedSearchContent: cachedSearch,
            showsProjectScope: scope == nil,
            openSessionID: openSessionID,
            sidebar: sidebar,
            phone: phoneList,
            scrollToTop: scrollToTop,
            actions: rowActions,
            palette: palette,
            onRefresh: { await workbench.refreshAndWait() },
            onScrollActive: { scrolling in
                workbench.setHomeListScrolling(scrolling && scenePhase == .active, owner: ObjectIdentifier(rowActions))
            }
        )
        .onDisappear { workbench.setHomeListScrolling(false, owner: ObjectIdentifier(rowActions)) }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { workbench.setHomeListScrolling(false, owner: ObjectIdentifier(rowActions)) }
        }
        .navigationDestination(isPresented: $showingCachedSearch) {
            CachedSearchView(workbench: workbench, query: trimmedQuery)
        }
    }
    private func sessionRow(_ session: Session, underProject: Bool, workItem: WorkItemSummary?) -> some View {
        // When waiting or failure takes precedence in the row's label, VoiceOver can still read the task state.
        let priorityStatus = session.state == .waiting || (session.state == .failed && session.id != openSessionID && SidebarModelKt.isDoneUnseen(session: session))
        return SessionRow(session: session, workbench: workbench, projectIndex: projectIndex, openSessionID: openSessionID,
                          showsProject: scope == nil && !underProject, actions: rowActions, sidebar: sidebar)
            .accessibilityValue(priorityStatus ? workItem.map { TaskStatusIcon.label($0.status) } ?? "" : "")
    }

    /// 项目 ▾ opens the project sheet; with a project picked it shows its name, highlighted.
    private var projectChip: some View {
        let picked = scopedProject
        let title = picked?.name ?? (sidebar || phoneList ? String(localized: "全部项目", bundle: .riffet) : String(localized: "项目", bundle: .riffet))
        return RiffetChipButton(title: title, highlighted: picked != nil) { showingProjects = true }
            .frame(maxWidth: 180).fixedSize()
            .accessibilityLabel(String(localized: "项目", bundle: .riffet)).accessibilityIdentifier("sessionProjectFilter")
    }
    /// A filter's title with how many sessions need the reader or are working, when that is a count to act on.
    private func filterTitle(_ filter: HomeFilter, stats: HomeStatsCache) -> String {
        let total: Int
        switch filter {
        case .running: total = stats.runningCount
        case .waiting: total = stats.waitingCount + workbench.plugins.waitingApprovals
        default: return filter.title
        }
        return total > 0 ? "\(filter.title) \(total)" : filter.title
    }
    private var shownApprovals: [ServerApproval] {
        workbench.plugins.listedApprovals(query: trimmedQuery, shown: (filter == .all || filter == .waiting) && scope == nil && tag == nil)
    }
    private var serverScopeSymbol: String {
        switch effectiveServerScope {
        case .local: "laptopcomputer"
        case .relevant: "link"
        case .all: "globe"
        case .peer: "server.rack"
        }
    }
    private var serverChip: some View {
        RiffetIconChipButton(systemImage: serverScopeSymbol, highlighted: serverScopeLabel != nil) {
            showingServers = true
        }
        .accessibilityLabel(String(localized: "服务器范围", bundle: .riffet))
        .accessibilityValue(serverScopeLabel ?? String(localized: "本机与本机发起", bundle: .riffet))
        .accessibilityIdentifier("sessionServerFilter")
    }
    /// The status chips lead the list and scroll with it; a tag filter and a sync failure follow as quiet lines.
    @ViewBuilder private var controlsHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 0) {
                if !peerServers.isEmpty {
                    serverChip.padding(.leading, RiffetMetrics.pageInset).zIndex(1)
                    projectChip.padding(.leading, RiffetMetrics.terminalInset).zIndex(1)
                } else {
                    projectChip.padding(.leading, RiffetMetrics.pageInset).zIndex(1)
                }
                // The bar insets its chips by the page margin; pull it back so they follow the project chip closely.
                let stats = homeStats
                if phoneList {
                    Spacer(minLength: RiffetMetrics.floatingGap)
                    Menu {
                        Picker(String(localized: "状态", bundle: .riffet), selection: $filter) {
                            ForEach(filters, id: \.self) { item in
                                Text(filterTitle(item, stats: stats)).tag(item)
                            }
                        }
                    } label: {
                        Label(filter == .all ? String(localized: "全部状态", bundle: .riffet) : filterTitle(filter, stats: stats),
                              systemImage: "line.3.horizontal.decrease")
                            .labelStyle(.titleAndIcon).riffetFont(.label).lineLimit(1)
                            .foregroundStyle(filter == .all ? palette.fg2 : palette.accent)
                            .frame(minHeight: RiffetMetrics.hitTarget)
                    }
                    .accessibilityIdentifier("sessionFilter")
                    .padding(.trailing, RiffetMetrics.pageInset)
                } else {
                    RiffetChipBar(items: filters.map { .init(value: $0, title: filterTitle($0, stats: stats)) }, selection: $filter)
                        .padding(.leading, RiffetMetrics.terminalInset - RiffetMetrics.pageInset).clipped()
                        .accessibilityIdentifier("sessionFilter")
                }
            }
            if let tag {
                Button { self.tag = nil } label: {
                    Label("标签：\(tag)", systemImage: "xmark.circle.fill").riffetFont(.caption).foregroundStyle(palette.fg3)
                }
                .buttonStyle(RiffetDimPressStyle()).padding(.horizontal, RiffetMetrics.pageInset)
            }
            if inlineSearchResult?.error == nil, let failure = listFailure { syncFailure(failure) }
        }
        // Graded down the page: bar, search, chips, the first group title (8, 12, 20).
        .padding(.bottom, phoneList ? RiffetMetrics.floatingGap : RiffetMetrics.groupGap + RiffetMetrics.floatingGap)
    }
    private func syncFailure(_ message: String) -> some View {
        RiffetNotice(kind: .warning, title: String(localized: "无法同步会话", bundle: .riffet), message: message,
                     actionTitle: String(localized: "重试", bundle: .riffet), action: { workbench.store.retryConnection() }, boxed: true)
            .padding(.horizontal, RiffetMetrics.pageInset)
    }
    var body: some View {
        // Refreshed each pass on the same object (see `SessionRowActions`).
        let _ = rowActions.open = { [onOpen] in onOpen.run($0) }
        let _ = rowActions.rename = { title = $0.title; renaming = $0 }
        let _ = rowActions.tag = { tags = $0.tags.joined(separator: ", "); tagging = $0 }
        let _ = rowActions.toggleProject = { toggleProject($0) }
        let _ = rowActions.toggleProjectPin = { toggleProjectPin($0) }
        Group {
            if sidebar { sidebarList } else { renameAlertHome }
        }.alert("编辑标签", isPresented: taggingPresented) { tagActions }
    }
    private var sidebarList: some View {
        VStack(alignment: .leading, spacing: 0) {
            if sidebarSearching {
                HStack {
                    TextField(String(localized: "搜索会话、项目与消息", bundle: .riffet), text: $query)
                        .focused($sidebarSearchFocused).riffetFont(.body).submitLabel(.search)
                    Button {
                        query = ""; sidebarSearching = false
                    } label: { Image(systemName: "xmark").accessibilityLabel(String(localized: "关闭", bundle: .riffet)) }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, RiffetMetrics.pageInset)
                .frame(minHeight: RiffetMetrics.hitTarget)
            }
            projectChip.padding(.horizontal, RiffetMetrics.pageInset).padding(.vertical, RiffetMetrics.floatingGap)
                .riffetAdaptivePicker(isPresented: $showingProjects) {
                    ProjectScopeSheet(entries: scopeEntries, selection: scope, serverNames: homeStats.projectServerNames) { scope = $0?.id }
                }
            sessionList
                .riffetHideTopScrollEdge().scrollDismissesKeyboard(.interactively)
        }
        .onChange(of: padScene?.searchRequest, initial: true) { old, request in
            guard let request, request > 0, old != request || !sidebarSearching else { return }
            sidebarSearching = true
            sidebarSearchFocused = true
        }
        .onChange(of: scope) { _, value in savePreference(value, field: "project") }
        .onChange(of: showingProjects) { _, open in padScene?.sidebarPicker = open }
        .alert(String(localized: "重命名", bundle: .riffet), isPresented: renamingPresented) { renameActions }
    }

    private var decoratedHome: some View {
        let search = padScene.map { scene in
            Binding(get: { scene.taskSearchOpen }, set: { scene.taskSearchOpen = $0 })
        }
        return sessionList
            // UIKit insets the first row. Let the collection scroll behind the navigation bar
            // so the system can draw the same scroll edge as on the other tabs.
            .ignoresSafeArea(.container, edges: .top)
            .background(palette.bg)
            .scrollDismissesKeyboard(.interactively)
            // Centred in the bar, as on 团队 and pushed pages: a left-aligned large title stood apart from every other page (ios.md §2.1).
            .navigationTitle(RootTab.tasks.title)
            .toolbarTitleDisplayMode(.inline)
            .riffetSearchable(text: $query, prompt: String(localized: "搜索会话、项目与消息", bundle: .riffet), isPresented: search, folded: false)
            .toolbar { homeToolbar }
            .task(id: activeMessageSearch) { [key = activeMessageSearch] in await searchCachedMessages(key) }
            // Connection status only shows while the list is not live.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if statusShown && statusPending {
                    HStack(spacing: 6) {
                        RiffetStatusDot(state: .waiting, size: 6)
                        Text(connectionStatus).lineLimit(1)
                    }.riffetFont(.caption).foregroundStyle(palette.fg2)
                        .padding(.horizontal, RiffetMetrics.groupGap).frame(minHeight: 28)
                        .riffetGlass(in: Capsule())
                        .frame(maxWidth: .infinity).padding(.bottom, RiffetMetrics.terminalInset)
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel("\(connectionStatus)，服务器 \(workbench.baseURL.host ?? "Mac")")
                }
            }
            .task(id: statusPending) {
                statusShown = false
                guard statusPending else { return }
                // After launch the device copy shows until the live list arrives, often within a moment:
                // shown at once, the status would only blink.
                try? await Task.sleep(for: .seconds(1))
                if !Task.isCancelled { statusShown = true }
            }
            .sheet(isPresented: $showingServers) {
                ServerScopeSheet(peers: peerServers, selectedScope: effectiveServerScope, selectedPeerID: effectiveServerPeerID) { nextScope, peerID in
                    serverScope = nextScope
                    serverScopePeerID = peerID
                }
            }
            .sheet(isPresented: $showingProjects) {
                ProjectScopeSheet(entries: scopeEntries, selection: scope, serverNames: homeStats.projectServerNames) { scope = $0?.id }
            }
    }
    private var preferenceHome: some View {
        decoratedHome
            .onChange(of: scope) { (_: String?, value: String?) in savePreference(value, field: "project") }
            .onChange(of: filter) { (_: HomeFilter, value: HomeFilter) in savePreference(value.rawValue, field: "filter") }
            .onChange(of: grouping) { (_: HomeGrouping, value: HomeGrouping) in savePreference(value.rawValue, field: "grouping") }
            .onChange(of: tag) { (_: String?, value: String?) in savePreference(value, field: "tag") }
            .onChange(of: trimmedQuery) { _, value in
                filterCollapsed.removeAll()
                if value.isEmpty { messageSearch = nil }
            }
            .onChange(of: scopeIsUnavailable, initial: true) { (_: Bool, unavailable: Bool) in
                if unavailable { scope = nil }
            }
    }
    private func savePreference(_ value: String?, field: String) {
        AppStateDefaults.store.set(value, forKey: preferenceKey + field)
    }
    private var renameAlertHome: some View {
        preferenceHome.alert("重命名会话", isPresented: renamingPresented) { renameActions }
    }
    private var renamingPresented: Binding<Bool> {
        Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })
    }
    private var taggingPresented: Binding<Bool> {
        Binding(get: { tagging != nil }, set: { if !$0 { tagging = nil } })
    }
    @ViewBuilder private var renameActions: some View {
        TextField("名称", text: $title)
        Button("保存", action: saveTitle).disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        Button("取消", role: .cancel) { renaming = nil }
    }
    @ViewBuilder private var tagActions: some View {
        TextField("工作, 紧急", text: $tags)
        Button("保存", action: saveTags)
        Button("取消", role: .cancel) { tagging = nil }
    }
    private func saveTitle() {
        guard let session = renaming else { return }
        let updatedTitle = title
        renaming = nil
        Task { await workbench.update(session, title: updatedTitle) }
    }
    private func saveTags() {
        guard let session = tagging else { return }
        let updatedTags: [String] = tags
            .split(whereSeparator: { character in character == "," || character == "，" })
            .map { String($0).trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        tagging = nil
        Task { await workbench.update(session, tags: updatedTags) }
    }
    @ToolbarContentBuilder private var homeToolbar: some ToolbarContent {
        if phoneList, let onOpenInbox {
            ToolbarItem(placement: .topBarLeading) {
                Button(action: onOpenInbox) { Image(systemName: "tray") }
                    .accessibilityLabel(String(localized: "收件箱", bundle: .riffet))
            }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                let filterTags = homeStats.availableTags
                // Values lead and carry no icon, so neither do the actions after them (mobile.md §1.1).
                // Titled like Android's menu label. A Picker's own label never shows in a menu, and wrapped in a
                // titled Section it drops the title, so each value is a Toggle: the menu draws it checked like one.
                Section(String(localized: "排列方式", bundle: .riffet)) {
                    ForEach(HomeGrouping.allCases, id: \.self) { value in
                        Toggle(value.title, isOn: Binding(get: { grouping == value }, set: { _ in grouping = value }))
                    }
                }
                Section {
                    Picker(String(localized: "按标签筛选", bundle: .riffet), selection: $tag) {
                        Text(String(localized: "所有标签", bundle: .riffet)).tag(String?.none)
                        ForEach(filterTags, id: \.self) { Text(verbatim: $0).tag(String?.some($0)) }
                    }
                    .pickerStyle(.menu).disabled(filterTags.isEmpty)
                    if scope != nil || tag != nil || filter != .all { Button("清除筛选") { scope = nil; tag = nil; filter = .all } }
                }
                if let project = scopedProject {
                    Section(project.name) {
                        if phoneList, let onNewSessionInProject, workbench.projects.contains(where: { $0.id == project.id }) {
                            Button(String(localized: "在此项目新建", bundle: .riffet)) { onNewSessionInProject(project.id) }
                                .disabled(!workbench.drafts.canSelectNewTarget)
                        }
                        projectLinks(project)
                    }
                }
                Section {
                    Button(String(localized: "全部标为已读", bundle: .riffet)) { Task { await workbench.markAllSeen() } }
                }
            } label: { Image(systemName: "ellipsis") }.accessibilityLabel("更多")
        }
    }
    /// The list's rows in order: what needs the reader, then what is still working, lead; a pinned
    /// session that is running shows among the running ones and returns to 置顶 when it settles.
    private func listItems() -> [HomeListItem] {
        var items: [HomeListItem] = []
        func group(_ key: String, _ title: String, _ sessions: [Session], leading: [HomeListItem] = []) {
            guard !sessions.isEmpty || !leading.isEmpty else { return }
            items.append(.header("group." + key, title, count: sessions.count + leading.count, first: items.isEmpty))
            items.append(contentsOf: leading + sessions.map { .session($0, underProject: false) })
        }
        func priorityGroups(waiting: [Session], running: [Session], pinned: [Session]) {
            group("waiting", String(localized: "待处理", bundle: .riffet), waiting, leading: shownApprovals.map(HomeListItem.approval))
            group("running", String(localized: "正在运行", bundle: .riffet), running)
            group("pinned", String(localized: "置顶", bundle: .riffet), pinned)
        }
        func projectGroup(_ project: Project, sessions: [Session], unreadCount: Int) {
            guard !sessions.isEmpty else { return }
            let collapsed = trimmedQuery.isEmpty ? collapsedProjects.contains(project.id) : filterCollapsed.contains(project.id)
            items.append(.project(project, count: sessions.count, collapsed: collapsed, unreadCount: unreadCount, first: items.isEmpty))
            if !collapsed { items.append(contentsOf: sessions.map { .session($0, underProject: true) }) }
        }

        if let projected = defaultContent {
            let waitingCount = projected.live.prefix { $0.state == .waiting }.count
            let pinned = projected.pinned
            let groups = projected.groups
            let buckets = projected.buckets
            // The shared projection already keeps all active rows ahead of settled ones.
            // On iPhone, lift unread failures out of those settled rows once.
            var waiting = Array(projected.live.prefix(waitingCount))
            if phoneList {
                waiting += pinned.filter(needsAttention)
                for entry in groups { waiting += entry.sessions.filter(needsAttention) }
                for bucket in buckets { waiting += bucket.sessions.filter(needsAttention) }
            }
            priorityGroups(waiting: waiting, running: Array(projected.live.dropFirst(waitingCount)),
                           pinned: phoneList ? pinned.filter { !needsAttention($0) } : pinned)
            let snapshot = presentation
            let open = openSessionID.flatMap { snapshot.sessionById(sessionId: $0) }
            for entry in groups where !entry.sessions.isEmpty {
                let unreadCount = snapshot.projectSummaryOf(projectId: entry.project.id)?.unreadCount ?? 0
                let openIsUnread = unreadCount > 0 && (open.map { SidebarModelKt.isDoneUnseen(session: $0) } ?? false) &&
                    entry.sessions.contains { $0.id == openSessionID }
                let visible = phoneList ? entry.sessions.filter { !needsAttention($0) } : entry.sessions
                let movedUnread = entry.sessions.count - visible.count
                projectGroup(entry.project, sessions: visible, unreadCount: max(0, Int(unreadCount) - movedUnread - (openIsUnread ? 1 : 0)))
            }
            for bucket in buckets {
                let visible = phoneList ? bucket.sessions.filter { !needsAttention($0) } : bucket.sessions
                group("time." + bucket.label, bucket.label, visible)
            }
            return items
        }

        let scoped = scopedSessions
        let visible = matchingTitles(in: scoped)
        if inlineSearchKey != nil {
            group("waiting", String(localized: "待处理", bundle: .riffet), [], leading: shownApprovals.map(HomeListItem.approval))
            group("search.sessions", String(localized: "会话", bundle: .riffet), visible)
            if let result = inlineSearchResult, !result.hits.isEmpty {
                let eligibleIDs = Set(scoped.map(\.id))
                let hits = result.hits.filter { eligibleIDs.contains($0.sessionId) }
                group("search.messages", String(localized: "消息 · 本机缓存", bundle: .riffet), [], leading: hits.map(HomeListItem.message))
            }
            return items
        }
        items.reserveCapacity(visible.count)
        let settled = visible.filter { !$0.state.isActive && !needsAttention($0) }
        priorityGroups(waiting: visible.filter(needsAttention),
                       running: visible.filter { $0.state != .waiting && $0.state.isActive },
                       pinned: settled.filter { $0.pinnedAt != nil })
        let recent = settled.filter { $0.pinnedAt == nil }
        if grouping == .project && scope == nil {
            let projectMap = projectIndex.resolved(in: list, showArchived: filter == .archived)
            let projectOrder = Dictionary(list.projects.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
            var grouped: [String: (project: Project, sessions: [Session])] = [:]
            var unknown: [Session] = []
            for session in recent {
                if let target = projectMap[session.projectId] {
                    if grouped[target.id] == nil {
                        grouped[target.id] = (target, [session])
                    } else {
                        grouped[target.id]?.sessions.append(session)
                    }
                } else {
                    unknown.append(session)
                }
            }
            struct ProjectGroupEntry {
                let project: Project
                let sessions: [Session]
                let tier: Int
                let pinnedAt: TimeInterval
                let newestActivity: TimeInterval
                let updatedAt: TimeInterval
                let orderIndex: Int
            }
            let sortedGroups = grouped.values.map { entry -> ProjectGroupEntry in
                let project = entry.project
                let tier: Int = project.system != nil ? 2 : (project.pinnedAt != nil ? 0 : 1)
                let newestActivity = entry.sessions.reduce(-TimeInterval.infinity) { best, session in
                    max(best, serverTimestamp(SidebarModelKt.activityAt(session: session)))
                }
                return ProjectGroupEntry(
                    project: project,
                    sessions: entry.sessions,
                    tier: tier,
                    pinnedAt: serverTimestamp(project.pinnedAt),
                    newestActivity: newestActivity,
                    updatedAt: serverTimestamp(project.updatedAt),
                    orderIndex: projectOrder[project.id] ?? Int.max
                )
            }.sorted { lhs, rhs in
                if lhs.tier != rhs.tier { return lhs.tier < rhs.tier }
                if lhs.tier == 0 && lhs.pinnedAt != rhs.pinnedAt { return lhs.pinnedAt > rhs.pinnedAt }
                if lhs.newestActivity != rhs.newestActivity { return lhs.newestActivity > rhs.newestActivity }
                if lhs.updatedAt != rhs.updatedAt { return lhs.updatedAt > rhs.updatedAt }
                return lhs.orderIndex < rhs.orderIndex
            }
            for entry in sortedGroups {
                let unreadCount = entry.sessions.count { $0.id != openSessionID && SidebarModelKt.isDoneUnseen(session: $0) }
                projectGroup(entry.project, sessions: entry.sessions, unreadCount: unreadCount)
            }
            group("unknown", String(localized: "其他会话", bundle: .riffet), unknown)
        } else {
            for time in timeGroups(recent) { group("time." + time.title, time.title, time.items) }
        }
        return items
    }

    private func serverTimestamp(_ value: String?) -> TimeInterval {
        ServerTime.date(value)?.timeIntervalSinceReferenceDate ?? -TimeInterval.infinity
    }
    private func toggleProjectPin(_ project: Project) {
        let pinned = project.pinnedAt == nil
        Task {
            do { try await workbench.updateProject(project, pinned: pinned) }
            catch is CancellationError {}
            catch { RiffetToastCenter.shared.error(error.riffetMessage) }
        }
    }

    private func timeGroups(_ sessions: [Session]) -> [(title: String, items: [Session])] {
        // The same bands as Android's list: by calendar day, the last two counting today.
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: .now)
        let week = calendar.date(byAdding: .day, value: -6, to: today)!
        let month = calendar.date(byAdding: .day, value: -29, to: today)!
        let groups = Dictionary(grouping: sessions) { session -> Int in
            guard let date = ServerTime.date(SidebarModelKt.activityAt(session: session)) else { return 4 }
            if date >= today { return 0 }
            if calendar.isDateInYesterday(date) { return 1 }
            if date >= week { return 2 }
            if date >= month { return 3 }
            return 4
        }
        return [(0, String(localized: "今天", bundle: .riffet)), (1, String(localized: "昨天", bundle: .riffet)), (2, String(localized: "近 7 天", bundle: .riffet)),
                (3, String(localized: "近 30 天", bundle: .riffet)), (4, String(localized: "更早", bundle: .riffet))].compactMap { key, name in groups[key].map { (name, $0) } }
    }
    /// Section titles are plain rows, not List section headers: no sticky band and no system edge material. The
    /// title outranks its rows (13/500 in the text colour), the count sits on the times' edge (Android `SectionLabel`).
    private func groupHeader(_ title: String, count: Int, first: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: RiffetMetrics.floatingGap) {
            Text(title).riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: 0)
            Text(verbatim: "\(count)").riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
        }
        .padding(.horizontal, RiffetMetrics.pageInset)
        .padding(.top, first ? 0 : RiffetMetrics.groupGap * 2).padding(.bottom, RiffetMetrics.floatingGap / 2)
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
            .listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }
    private func toggleProject(_ id: String) {
        if !trimmedQuery.isEmpty {
            withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) {
                if filterCollapsed.contains(id) { filterCollapsed.remove(id) } else { filterCollapsed.insert(id) }
            }
            return
        }
        withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) {
            if collapsedProjects.contains(id) { collapsedProjects.remove(id) } else { collapsedProjects.insert(id) }
        }
        AppStateDefaults.store.set(Array(collapsedProjects), forKey: preferenceKey + "collapsedProjects")
    }
    /// What the new-session page does not offer: files, changes and the terminal live there.
    @ViewBuilder private func projectLinks(_ project: Project) -> some View {
        // Both open the Git page on their view, so its tabs, bar and refresh are the same from here.
        NavigationLink { ProjectChangesView(workbench: workbench, project: project, tab: .checkpoints) } label: { Text(gitText("Checkpoints")) }
        NavigationLink { ProjectChangesView(workbench: workbench, project: project, tab: .worktrees) } label: { Text(gitText("Worktrees")) }
    }
}

private struct MessageSearchKey: Equatable {
    let workbench: ObjectIdentifier
    let query: String
    let loaded: Bool
    let project: String?
    let tag: String?
    let filter: HomeFilter
    let serverScope: String
    let peer: String?
}

private struct CachedMessageSearch {
    let key: MessageSearchKey
    let hits: [IndexHit]
    var error: String?
}

/// The 项目 sheet's entries for one list, scope and selection; a reference, so filling it from `body` redraws nothing.
@MainActor private final class ScopeEntriesCache {
    var key: [AnyHashable] = []
    var entries: [ProjectScopeEntry] = []
}

@MainActor private final class HomeStatsCache {
    struct Key: Equatable {
        let list: HeldIdentity
        let scope: ServerScopeKind
        let peerID: String?
        let locale: String
        let projected: Bool
        let phone: Bool
    }

    var key: Key?
    var runningCount = 0
    var waitingCount = 0
    var availableTags: [String] = []
    var projectServerNames: [String: String] = [:]
}
