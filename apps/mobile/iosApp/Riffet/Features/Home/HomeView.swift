import SwiftUI
import RiffetKit

enum MobileRoute: Hashable { case session(String, Bool), member(String), approval(String, String) } // approval: server id, `pluginId/id`

/// The tabs, in the bar's order. A launch opens the one chosen in 设置 → 交互与输入; 新会话 until then.
enum RootTab: String, CaseIterable {
    case newTask, assistant, tasks, settings
    /// The title with the server's team in mind: the second tab is 团队 once the server has members, else 助理.
    func title(team: Bool) -> String { self == .assistant && team ? String(localized: "团队", bundle: .riffet) : title }
    static let launchKey = "riffet.ios.launch-tab"
    static var launch: RootTab { RootTab(rawValue: UserDefaults.standard.string(forKey: launchKey) ?? "") ?? .newTask }
    var title: String {
        switch self {
        case .newTask: String(localized: "新会话", bundle: .riffet)
        case .assistant: String(localized: "助理", bundle: .riffet)
        case .tasks: String(localized: "会话", bundle: .riffet)
        case .settings: String(localized: "设置", bundle: .riffet)
        }
    }
}

/// The tabs. `workbench` is nil while no server is connected: the same tabs show, the pages that need a
/// server show `NeedsServerView`, and 新会话 holds the setup card (patterns.md §1.5).
struct RiffetRootView: View {
    let workbench: Workbench?
    @Environment(\.palette) private var palette
    @Environment(AppModel.self) private var model
    @State private var pad = PadScene()
    @State private var previousWidth: CGFloat = 0
    @State private var windowed = false
    // Scene storage, not @State, so the selected tab also survives this root
    // being rebuilt (new workbench, scene restoration). The `.tag` on each tab
    // below is load-bearing, not decoration: without tags TabView loses the
    // selection on any redraw driven by a global observable change.
    @SceneStorage("riffet.root-tab") private var tabRaw = RootTab.launch.rawValue
    @State private var newPath: [MobileRoute] = []
    @State private var assistantPath: [MobileRoute] = []
    @State private var taskPath: [MobileRoute] = []
    @State private var openFromList = RouteAction()
    @State private var teamNavigator = TeamNavigator()
    /// Bumped when the current Tasks tab is tapped again; the list scrolls to its top.
    @State private var tasksScrollTop = 0
    @State private var deletionShown = false
    @State private var deletionConfirmed = false
    private var currentTab: RootTab { RootTab(rawValue: tabRaw) ?? .newTask }
    private var tabSelection: Binding<RootTab> {
        Binding(get: { currentTab }, set: { value in
            if value == currentTab, value == .tasks { tasksScrollTop += 1 }
            tabRaw = value.rawValue
        })
    }
    /// The server has team members: the 助理 tab is 团队.
    private var teamTab: Bool { workbench?.homeList.teamMembers != nil }
    /// What the pages of the 团队 stack open, bound to this stack's path on each pass.
    private var refreshedTeamNavigator: TeamNavigator {
        teamNavigator.open = { assistantPath.append(.session($0, false)) }
        teamNavigator.popToRoot = { assistantPath = [] }
        teamNavigator.switchMember = { openMember($0) }
        return teamNavigator
    }
    /// Each tab's badge counts the waiting conversations it lists: 团队 the members', 任务 the rest.
    private var waiting: WaitingCounts? {
        guard let list = workbench?.homeList else { return nil }
        return waitingCounts(sessions: list.sessions, projects: list.projects, team: list.teamMembers != nil)
    }
    private var openTaskID: String? {
        if case let .session(id, _)? = stackTop { return id }
        return currentTab == .assistant ? workbench?.visibleSessionID : nil
    }

    var body: some View {
        GeometryReader { geometry in
            let layout = PadLayout(width: geometry.size.width, height: geometry.size.height, previousWidth: previousWidth, inspectorRequested: pad.inspectorOpen, windowed: windowed)
            let floating = layout.isTablet && !layout.sidebarDocked && pad.sidebarOpen && layout.width >= previousWidth
            @Bindable var pad = pad
            tabs
                .padding(.leading, layout.sidebarDocked && workbench != nil ? RiffetMetrics.sidebarWidth : 0)
                .overlay(alignment: .leading) {
                    if let workbench, layout.sidebarDocked || floating || pad.sidebarPicker {
                        ZStack(alignment: .leading) {
                            if floating { PadScrim { pad.sidebarOpen = false } }
                            PadSidebar(workbench: workbench, sessionID: openTaskID, actions: sidebarActions,
                                       new: { startNew() }, team: openTeam)
                                .frame(width: RiffetMetrics.sidebarWidth)
                                .modifier(PadPaneShadow(floating: floating))
                                .opacity(layout.sidebarDocked || floating ? 1 : 0)
                                .allowsHitTesting(layout.sidebarDocked || floating)
                                .accessibilityHidden(!layout.sidebarDocked && !floating)
                        }
                    }
                }
                .background { PadWindowMeasurement { windowed = $0 }.allowsHitTesting(false) }
                .environment(\.padLayout, layout)
                .environment(\.padScene, pad)
                .environment(\.teamNavigator, refreshedTeamNavigator)
                .focusedSceneValue(\.workbenchSearch, workbench == nil ? nil : { showSearch(layout) })
                .onChange(of: layout.width, initial: true) { _, width in
                    var transaction = Transaction()
                    transaction.disablesAnimations = true
                    withTransaction(transaction) {
                        if width < previousWidth { pad.sidebarOpen = false }
                        if !layout.showsInspector { pad.inspectorOpen = false }
                        if layout.isTablet && currentTab == .settings {
                            tabRaw = RootTab.newTask.rawValue
                            pad.settingsOpen = true
                        }
                        previousWidth = width
                    }
                }
                .animation(nil, value: layout.width)
                .onChange(of: tabRaw) { _, _ in pad.inspectorOpen = false }
                .sheet(isPresented: Binding(get: { pad.settingsOpen && layout.width >= RiffetMetrics.dockedSidebarMinWidth },
                                            set: { if !$0 && layout.width >= RiffetMetrics.dockedSidebarMinWidth { pad.settingsOpen = false } })) {
                    padSettings().environment(\.padLayout, layout)
                        .frame(width: min(RiffetMetrics.settingsSheetMaxWidth, layout.width - 2 * RiffetMetrics.settingsSheetInset))
                        .frame(height: layout.height - 2 * RiffetMetrics.settingsSheetInset)
                        .presentationSizing(.fitted)
                        .presentationBackground(palette.bgSubtle)
                }
                .fullScreenCover(isPresented: Binding(get: { pad.settingsOpen && layout.width < RiffetMetrics.dockedSidebarMinWidth },
                                                      set: { if !$0 && layout.width < RiffetMetrics.dockedSidebarMinWidth { pad.settingsOpen = false } })) {
                    padSettings().environment(\.padLayout, layout)
                        .presentationBackground(palette.bgSubtle)
                }
        }
    }

    private func padSettings() -> some View {
        NavigationStack { SettingsView(workbench: workbench, tablet: true) }
    }

    private func showSearch(_ layout: PadLayout) {
        if layout.isTablet {
            pad.search()
        } else {
            tabRaw = RootTab.tasks.rawValue
            taskPath = []
            pad.taskSearchOpen = true
        }
    }

    private var sidebarActions: RouteAction {
        openFromList.run = { route in
            pad.sidebarOpen = false
            tabRaw = RootTab.tasks.rawValue
            openTask(route, tablet: true)
        }
        return openFromList
    }

    private func startNew() {
        pad.sidebarOpen = false
        pad.inspectorOpen = false
        tabRaw = RootTab.newTask.rawValue
        newPath = []
    }

    private func openTeam() {
        pad.sidebarOpen = false
        tabRaw = RootTab.assistant.rawValue
        if case .member? = assistantPath.first { return }
        guard let workbench else { return }
        let lastMember: AgentMember?
        if case let .session(id, _)? = assistantPath.first, let session = workbench.listedSession(id) {
            lastMember = workbench.member(of: session)
        } else {
            lastMember = nil
        }
        if let member = lastMember ?? sortTeamMembers(members: workbench.teamMembers ?? [], order: workbench.settings?.teamMemberOrder).first {
            openMember(member.id)
        }
    }

    private func openMember(_ id: String) {
        pad.inspectorOpen = false
        tabRaw = RootTab.assistant.rawValue
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { assistantPath = [.member(id)] }
    }

    private var tabs: some View {
        let waiting = self.waiting
        return TabView(selection: tabSelection) {
            NavigationStack(path: $newPath) {
                Group {
                    if let workbench {
                        NewTaskView(workbench: workbench,
                                    onStart: { newPath.append(.session($0.id, false)) },
                                    onOpenSession: { newPath.append(.session($0, false)) })
                    } else {
                        UnconnectedNewTaskView(model: model)
                    }
                }
                    .background(TabBarVisibility(hidden: false))
                    .navigationDestination(for: MobileRoute.self) { destination($0) }
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: "plus.bubble").environment(\.symbolVariants, .none).accessibilityLabel("新会话") }
            .tag(RootTab.newTask)
            NavigationStack(path: $assistantPath) {
                Group {
                    if let workbench {
                        if teamTab { TeamRootView(workbench: workbench, onOpen: { assistantPath.append(.member($0)) }) }
                        else { AssistantRootView(workbench: workbench, onOpenSession: { assistantPath.append(.session($0, false)) }) }
                    }
                    else { NeedsServerView().navigationTitle(RootTab.assistant.title(team: teamTab)).navigationBarTitleDisplayMode(.inline).background(TabBarVisibility(hidden: false)) }
                }
                    .navigationDestination(for: MobileRoute.self) { destination($0) }
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: teamTab ? "person.2" : "sparkles").environment(\.symbolVariants, .none).accessibilityLabel(RootTab.assistant.title(team: teamTab)) }
            .tag(RootTab.assistant)
            .badge(Int(waiting?.team ?? 0))
            NavigationStack(path: $taskPath) {
                taskList
                    .background(TabBarVisibility(hidden: false))
                    .navigationDestination(for: MobileRoute.self) { destination($0) }
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: "checklist").environment(\.symbolVariants, .none).accessibilityLabel(RootTab.tasks.title) }
            .tag(RootTab.tasks)
            .badge(Int(waiting?.tasks ?? 0) + (workbench?.plugins.waitingApprovals ?? 0))
            NavigationStack {
                SettingsView(workbench: workbench)
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: "gearshape").environment(\.symbolVariants, .none).accessibilityLabel("设置") }
            .tag(RootTab.settings)
        }
        // The bar's current icon is primary; each page below goes back to accent.
        .tint(palette.primary)
        .environment(\.pluginState, workbench?.plugins)
        .task {
            consumeNavigation()
            if workbench == nil || model.landOnNewTask { tabRaw = RootTab.newTask.rawValue; model.landOnNewTask = false }
        }
        .environment(\.connectServer, { tabRaw = RootTab.newTask.rawValue })
        .confirmationDialog(deletionTitle, isPresented: $deletionShown, titleVisibility: .visible, presenting: workbench?.deletion) { request in
            Button(String(localized: "删除", bundle: .riffet), role: .destructive) {
                deletionConfirmed = true
                Task {
                    await workbench?.confirmDeletion(request)
                    if let failure = request.error { RiffetToastCenter.shared.error(failure); workbench?.deletion = nil }
                    else if workbench?.deletion === request { deletionConfirmed = false; deletionShown = true }
                }
            }
        } message: { request in
            Text(deletionSummary(request))
        }
        .onChange(of: workbench?.deletion?.id) { _, id in deletionConfirmed = false; deletionShown = id != nil }
        .onChange(of: deletionShown) { _, shown in if !shown && !deletionConfirmed { workbench?.deletion = nil } }
        .onChange(of: workbench?.removal) { _, removal in
            guard let ids = removal?.ids else { return }
            let gone: (MobileRoute) -> Bool = { if case let .session(id, _) = $0 { ids.contains(id) } else { false } }
            newPath.removeAll(where: gone)
            assistantPath.removeAll(where: gone)
            taskPath.removeAll(where: gone)
        }
        .onChange(of: model.pendingSessionID) { _, _ in consumeNavigation() }
        .onChange(of: model.pendingPrompt) { _, _ in consumeNavigation() }
        .onChange(of: model.pendingHome) { _, _ in consumeNavigation() }
        .onChange(of: model.pendingApproval) { _, _ in consumeNavigation() }
        // An operation's failure is a toast; a conversation that could not open says so on its own page
        // (`presentsOperationError` leaves that one to it).
        .onChange(of: workbench?.error) { _, error in
            guard let error, presentsOperationError else { return }
            RiffetToastCenter.shared.error(error)
            workbench?.error = nil
        }
    }
    private var deletionTitle: String {
        guard let session = workbench?.deletion?.session else { return "" }
        let name = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        return String(localized: "删除会话「\(name)」？", bundle: .riffet)
    }
    /// What the server says the deletion removes, in one sentence.
    private func deletionSummary(_ request: SessionDeletion) -> String {
        let effects = request.preview.effects
        var parts = [String(localized: "所有设备都会移除，无法恢复。项目文件和 CLI 历史保留。", bundle: .riffet)]
        if effects.discussions > 0 { parts.append(String(localized: "同时删除 \(Int(effects.discussions)) 个侧边聊天。", bundle: .riffet)) }
        if effects.schedules > 0 { parts.append(String(localized: "\(Int(effects.schedules)) 个定时计划继续运行。", bundle: .riffet)) }
        return parts.joined(separator: " ")
    }
    @ViewBuilder private var taskList: some View {
        if let workbench {
            // The action is refreshed each pass and handed over as the same object, so a push does not
            // count as a change to the list: a closure would, and the list body would run again.
            SessionHomeView(workbench: workbench, scrollToTop: tasksScrollTop, onOpen: phoneActions)
        } else {
            NeedsServerView().navigationTitle(RootTab.tasks.title).toolbarTitleDisplayMode(.inlineLarge)
        }
    }
    @State private var openFromPhone = RouteAction()
    private var phoneActions: RouteAction {
        openFromPhone.run = { openTask($0, tablet: false) }
        return openFromPhone
    }

    private func openTask(_ route: MobileRoute, tablet: Bool) {
        guard tablet else { taskPath.append(route); return }
        pad.inspectorOpen = false
        guard taskPath != [route] else { return }
        var swap = Transaction()
        swap.disablesAnimations = true
        withTransaction(swap) { taskPath = [route] }
    }
    @ViewBuilder private func destination(_ route: MobileRoute) -> some View {
        switch route {
        case let .session(id, attention):
            if let workbench { ConversationView(workbench: workbench, sessionID: id, focusApproval: attention).id(id)
                .background(TabBarVisibility(hidden: true)) }
        case let .member(id):
            if let workbench { TeamMemberPage(workbench: workbench, memberID: id).id(id).background(TabBarVisibility(hidden: true)) }
        case let .approval(server, key):
            if let workbench { PluginApprovalView(workbench: workbench, serverID: server, key: key).id(server + "|" + key).background(TabBarVisibility(hidden: true)) }
        }
    }
    private var stackTop: MobileRoute? {
        switch currentTab {
        case .newTask: newPath.last
        case .assistant: assistantPath.last
        case .tasks: taskPath.last
        case .settings: nil
        }
    }
    private var presentsOperationError: Bool {
        guard let workbench, workbench.error != nil else { return false }
        // Only the current tab's stack top can suppress the toast (its
        // conversation is being replaced anyway); another tab's leftover
        // destination must not hide an error from the page in front.
        if case let .session(id, _) = stackTop,
           workbench.selected?.id != id,
           workbench.listedSession(id) == nil { return false }
        return true
    }
    private func consumeNavigation() {
        guard let workbench else { return }
        if model.pendingHome { tabRaw = RootTab.tasks.rawValue; taskPath = []; model.pendingHome = false }
        if let open = model.pendingApproval { tabRaw = RootTab.tasks.rawValue; taskPath = [.approval(open.serverID, open.key)]; model.pendingApproval = nil }
        if let id = model.pendingSessionID {
            // The assistant's conversation is its tab, not a page of 任务.
            if workbench.teamMembers != nil, let session = workbench.listedSession(id), workbench.member(of: session) != nil {
                tabRaw = RootTab.assistant.rawValue; assistantPath = [.session(id, true)]
            } else if id == workbench.assistantMain?.id { tabRaw = RootTab.assistant.rawValue; assistantPath = [] }
            else { tabRaw = RootTab.tasks.rawValue; taskPath = [.session(id, true)] }
            model.pendingSessionID = nil
        }
        if let prompt = model.pendingPrompt {
            let draft = workbench.drafts.draft("new")
            // An empty prompt (⌘N, riffet://new) only opens the page; it leaves the draft as it was.
            if !prompt.isEmpty { draft.text = draft.text.isEmpty ? prompt : draft.text + "\n\n" + prompt }
            startNew(); model.pendingPrompt = nil
        }
    }
}

private enum HomeFilter: String, CaseIterable {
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
/// The list's arrangement, in Android's order and words; the raw values are what `@AppStorage` keeps.
private enum HomeGrouping: String, CaseIterable {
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
    @FocusState private var sidebarSearchFocused: Bool
    @State private var sidebarSearching = false
    @Environment(\.padScene) private var padScene
    @State private var query = ""
    @State private var scope: String?
    @State private var filter: HomeFilter
    @State private var grouping: HomeGrouping
    @State private var collapsedProjects: Set<String>
    @State private var filterCollapsed: Set<String> = []
    @State private var tag: String?
    @State private var showingProjects = false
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
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    private static let topID = "tasks.top"
    private var preferenceKey: String { "riffet.ios.\(workbench.baseURL.absoluteString).home." }
    private var list: SessionListState { workbench.homeList }

    init(workbench: Workbench, scrollToTop: Int = 0, openSessionID: String? = nil, onOpen: RouteAction, sidebar: Bool = false) {
        self.workbench = workbench
        self.scrollToTop = scrollToTop
        self.openSessionID = openSessionID
        self.onOpen = onOpen
        self.sidebar = sidebar
        let key = "riffet.ios.\(workbench.baseURL.absoluteString).home."
        let defaults = UserDefaults.standard
        _scope = State(initialValue: defaults.string(forKey: key + "project"))
        _filter = State(initialValue: HomeFilter(rawValue: defaults.string(forKey: key + "filter") ?? "") ?? .all)
        _grouping = State(initialValue: HomeGrouping(rawValue: defaults.string(forKey: key + "grouping") ?? "") ?? .time)
        _collapsedProjects = State(initialValue: Set(defaults.stringArray(forKey: key + "collapsedProjects") ?? []))
        _tag = State(initialValue: defaults.string(forKey: key + "tag"))
    }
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
    private var projectServerNames: [String: String] {
        guard !peerServers.isEmpty else { return [:] }
        var map: [String: String] = [:]
        for project in list.projects {
            if let badge = HomeServersKt.serverBadgeFor(objectId: project.id, list: list) { map[project.id] = badge.label }
        }
        return map
    }
    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func listedSessions(_ sessions: [Session]) -> [Session] {
        let unlisted = SidebarModelKt.unlistedSessionIds(sessions: list.sessions, openSessionId: openSessionID, projects: list.projects)
        let memberProjects = self.memberProjects
        return sessions.filter { !isTeamSession($0, memberProjects) && !unlisted.contains($0.id) }
    }

    private var sessions: [Session] {
        let projects = list.projects
        let liveProjectMap = resolvedProjectMap(projects, showArchived: false)
        let allProjectMap = resolvedProjectMap(projects, showArchived: true)
        let activeProjectMap = filter == .archived ? allProjectMap : liveProjectMap
        let names = Dictionary(projects.map { project -> (String, String) in
            if let originName = activeProjectMap[project.id]?.name, originName != project.name {
                return (project.id, "\(project.name) \(originName)")
            }
            return (project.id, project.name)
        }, uniquingKeysWith: { first, _ in first })
        // Quick chats have no project to scope by: 快速对话 lists the live ones, and 已归档 without a
        // project scope adds the archived ones; every other filter leaves them out.
        let chats = chatProject?.id
        let withChats = filter == .quickChat || (filter == .archived && scope == nil)
        let activeScope = effectiveServerScope
        let activePeer = effectiveServerPeerID
        let selfServerID = list.selfServerId
        let objectServers = list.objectServers
        let needle = trimmedQuery
        return listedSessions(order.sorted(list)).filter {
            ($0.id == openSessionID || activeScope == .all || HomeServersKt.inServerScope(session: $0, scope: activeScope, peerId: activePeer, selfServerId: selfServerID, objectServers: objectServers)) &&
            ($0.projectId == chats ? withChats : filter != .quickChat) &&
            (($0.archivedAt != nil || liveProjectMap[$0.projectId] == nil) == (filter == .archived)) &&
            (scope == nil || activeProjectMap[$0.projectId]?.id == scope || $0.projectId == scope || ($0.projectId == chats && filter == .quickChat)) &&
            (filter != .running || $0.state.isActive) && (filter != .waiting || $0.state == .waiting) &&
            (filter != .unread || $0.id == openSessionID || SidebarModelKt.isDoneUnseen(session: $0)) &&
            (tag == nil || $0.tags.contains(tag!)) &&
            (needle.isEmpty || "\($0.title) \(names[$0.projectId] ?? "") \($0.tags.joined(separator: " "))".localizedCaseInsensitiveContains(needle))
        }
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
        return list.projects.first { $0.id == scope }
    }
    /// 快速对话 only when the server keeps quick chats.
    private var filters: [HomeFilter] { HomeFilter.allCases.filter { $0 != .quickChat || chatProject != nil } }
    private var scopeIsUnavailable: Bool {
        guard let scope else { return false }
        let state = list
        // A missing project in the device copy or a failed read is not an authoritative removal.
        guard state.loaded, !state.loading, state.cachedAt == nil, state.error == nil else { return false }
        return !list.projects.contains { $0.id == scope && $0.archivedAt == nil && $0.isTaskTarget }
    }
    private var availableTags: [String] { Set(listedSessions(list.sessions).flatMap(\.tags)).sorted() }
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

    @ViewBuilder private var sessionList: some View {
        let visible = sessions
        ScrollViewReader { proxy in
            List {
                if !sidebar {
                    controlsHeader.id(Self.topID)
                        .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
                // One ForEach over headers and sessions. List runs its content closure for every item on
                // each pass, so the closure only picks the row's frame; what a row shows is worked out in
                // `SessionRowLabel`, for the rows on screen (ios-performance.md §2.4).
                ForEach(listItems(visible)) { item in
                    switch item {
                    case let .header(_, title, count, first): groupHeader(title, count: count, first: first)
                    case let .project(project, count, collapsed, unreadCount, first):
                        ProjectHeaderRow(
                            project: project,
                            count: count,
                            collapsed: collapsed,
                            unreadCount: unreadCount,
                            first: first,
                            actions: rowActions
                        )
                    case let .session(session):
                        SessionRow(session: session, workbench: workbench, openSessionID: openSessionID, showsProject: scope == nil, actions: rowActions, sidebar: sidebar)
                    case let .approval(approval):
                        PluginApprovalRow(entry: approval) { rowActions.open(.approval(approval.serverId, approval.approval.key)) }
                    }
                }
                if visible.isEmpty && shownApprovals.isEmpty {
                    Group {
                        if list.loading && !list.loaded {
                            ProgressView()
                        } else if !trimmedQuery.isEmpty {
                            ContentUnavailableView.search(text: trimmedQuery)
                        } else {
                            if filter == .waiting { ContentUnavailableView("没有待处理的请求", systemImage: "checkmark.circle") }
                            else { ContentUnavailableView("没有会话", systemImage: "bubble.left") }
                        }
                    }
                    .frame(maxWidth: .infinity).padding(.top, 48)
                    .listRowInsets(EdgeInsets()).listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
                if !trimmedQuery.isEmpty {
                    NavigationLink { CachedSearchView(workbench: workbench, query: trimmedQuery) } label: {
                        Label("在已缓存的消息中搜索", systemImage: "text.magnifyingglass").riffetFont(.body).foregroundStyle(palette.fg)
                    }
                    .listRowSeparator(.hidden).listRowBackground(Color.clear)
                }
            }
            .onScrollPhaseChange { _, phase in
                let scrolling = phase == .interacting || phase == .decelerating
                workbench.setHomeListScrolling(scrolling && scenePhase == .active, owner: ObjectIdentifier(rowActions))
            }
            .onChange(of: scrollToTop) { _, _ in withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) { proxy.scrollTo(Self.topID, anchor: .top) } }
        }
        .onDisappear { workbench.setHomeListScrolling(false, owner: ObjectIdentifier(rowActions)) }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { workbench.setHomeListScrolling(false, owner: ObjectIdentifier(rowActions)) }
        }
    }
    /// 项目 ▾ opens the project sheet; with a project picked it shows its name, highlighted.
    private var projectChip: some View {
        let picked = scopedProject
        let title = picked?.name ?? (sidebar ? String(localized: "全部项目", bundle: .riffet) : String(localized: "项目", bundle: .riffet))
        return RiffetChipButton(title: title, highlighted: picked != nil) { showingProjects = true }
            .frame(maxWidth: 180).fixedSize()
            .accessibilityLabel(String(localized: "项目", bundle: .riffet)).accessibilityIdentifier("sessionProjectFilter")
    }
    /// A filter's title with how many sessions need the reader or are working, when that is a count to act on.
    private func filterTitle(_ filter: HomeFilter) -> String {
        guard filter == .waiting || filter == .running else { return filter.title }
        let memberProjects = self.memberProjects
        let activeScope = effectiveServerScope
        let activePeer = effectiveServerPeerID
        let selfServerID = list.selfServerId
        let objectServers = list.objectServers
        let count = order.sorted(list).count { session in
            let stateMatches = filter == .waiting ? session.state == .waiting : session.state.isActive
            return stateMatches && session.archivedAt == nil && !isTeamSession(session, memberProjects) &&
                (activeScope == .all || HomeServersKt.inServerScope(session: session, scope: activeScope, peerId: activePeer, selfServerId: selfServerID, objectServers: objectServers))
        }
        let total = count + (filter == .waiting ? workbench.plugins.waitingApprovals : 0)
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
                RiffetChipBar(items: filters.map { .init(value: $0, title: filterTitle($0)) }, selection: $filter)
                    .padding(.leading, 6 - RiffetMetrics.pageInset).clipped()
                    .accessibilityIdentifier("sessionFilter")
            }
            if let tag {
                Button { self.tag = nil } label: {
                    Label("标签：\(tag)", systemImage: "xmark.circle.fill").riffetFont(.caption).foregroundStyle(palette.fg3)
                }
                .buttonStyle(RiffetDimPressStyle()).padding(.horizontal, RiffetMetrics.pageInset)
            }
            if let failure = listFailure { syncFailure(failure) }
        }
        // Graded down the page: bar, search, chips, the first group title (8, 12, 20).
        .padding(.top, 0).padding(.bottom, RiffetMetrics.groupGap + RiffetMetrics.floatingGap)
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
                    ProjectSheet(workbench: workbench, selection: scope, allLabel: String(localized: "全部项目", bundle: .riffet), serverNames: projectServerNames) { scope = $0?.id }
                }
            sessionList.listStyle(.plain).listRowSpacing(0).scrollContentBackground(.hidden)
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
            .listStyle(.plain)
            .listRowSpacing(0)
            // Rows set their own heights; the 44 floor would pad the group titles.
            .environment(\.defaultMinListRowHeight, 0)
            .scrollContentBackground(.hidden)
            .background(palette.bg)
            .scrollDismissesKeyboard(.interactively)
            // A tab's root: the large title in the bar's own row, level with ⋯, so no band opens above it (ios.md §2.1).
            .navigationTitle(RootTab.tasks.title)
            .toolbarTitleDisplayMode(.inlineLarge)
            .riffetSearchable(text: $query, prompt: String(localized: "搜索会话、项目与消息", bundle: .riffet), isPresented: search, folded: false)
            .refreshable { await workbench.refreshAndWait() }
            .toolbar { homeToolbar }
            // Connection status only shows while the list is not live.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if statusShown && statusPending {
                    HStack(spacing: 6) {
                        RiffetStatusDot(state: .waiting, size: 6)
                        Text(connectionStatus).lineLimit(1)
                    }.riffetFont(.caption).foregroundStyle(palette.fg2)
                        .padding(.horizontal, 12).frame(minHeight: 28)
                        .riffetGlass(in: Capsule())
                        .frame(maxWidth: .infinity).padding(.bottom, 6)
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
                ProjectSheet(workbench: workbench, selection: scope, allLabel: String(localized: "全部项目", bundle: .riffet), serverNames: projectServerNames) { scope = $0?.id }
            }
    }
    private var preferenceHome: some View {
        decoratedHome
            .onChange(of: scope) { (_: String?, value: String?) in savePreference(value, field: "project") }
            .onChange(of: filter) { (_: HomeFilter, value: HomeFilter) in savePreference(value.rawValue, field: "filter") }
            .onChange(of: grouping) { (_: HomeGrouping, value: HomeGrouping) in savePreference(value.rawValue, field: "grouping") }
            .onChange(of: tag) { (_: String?, value: String?) in savePreference(value, field: "tag") }
            .onChange(of: trimmedQuery) { (_: String, _: String) in filterCollapsed.removeAll() }
            .onChange(of: scopeIsUnavailable, initial: true) { (_: Bool, unavailable: Bool) in
                if unavailable { scope = nil }
            }
    }
    private func savePreference(_ value: String?, field: String) {
        UserDefaults.standard.set(value as Any?, forKey: preferenceKey + field)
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
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                let filterTags = availableTags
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
                    Section(project.name) { projectLinks(project) }
                }
                Section {
                    Button(String(localized: "全部标为已读", bundle: .riffet)) { Task { await workbench.markAllSeen() } }
                }
            } label: { Image(systemName: "ellipsis") }.accessibilityLabel("更多")
        }
    }
    /// The list's rows in order: what needs the reader, then what is still working, lead; a pinned
    /// session that is running shows among the running ones and returns to 置顶 when it settles.
    private func listItems(_ visible: [Session]) -> [HomeListItem] {
        let waiting = visible.filter { $0.state == .waiting }
        let running = visible.filter { $0.state != .waiting && $0.state.isActive }
        let settled = visible.filter { $0.state != .waiting && !$0.state.isActive }
        let pinned = settled.filter { $0.pinnedAt != nil }
        let recent = settled.filter { $0.pinnedAt == nil }
        var items: [HomeListItem] = []
        items.reserveCapacity(visible.count + 8)
        func group(_ key: String, _ title: String, _ sessions: [Session], leading: [HomeListItem] = []) {
            guard !sessions.isEmpty || !leading.isEmpty else { return }
            items.append(.header("group." + key, title, count: sessions.count + leading.count, first: items.isEmpty))
            items.append(contentsOf: leading + sessions.map(HomeListItem.session))
        }
        group("waiting", String(localized: "待处理", bundle: .riffet), waiting, leading: shownApprovals.map(HomeListItem.approval))
        group("running", String(localized: "正在运行", bundle: .riffet), running)
        group("pinned", String(localized: "置顶", bundle: .riffet), pinned)
        if grouping == .project && scope == nil {
            let projectMap = resolvedProjectMap(list.projects, showArchived: filter == .archived)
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
            let searching = !trimmedQuery.isEmpty
            for entry in sortedGroups {
                let collapsed = searching ? filterCollapsed.contains(entry.project.id) : collapsedProjects.contains(entry.project.id)
                // Waiting and running sessions are already lifted into their own top sections, so collapsed
                // project groups can only hide unread settled sessions.
                let unreadCount = entry.sessions.count { $0.id != openSessionID && SidebarModelKt.isDoneUnseen(session: $0) }
                items.append(.project(
                    entry.project,
                    count: entry.sessions.count,
                    collapsed: collapsed,
                    unreadCount: unreadCount,
                    first: items.isEmpty
                ))
                if !collapsed { items.append(contentsOf: entry.sessions.map(HomeListItem.session)) }
            }
            group("unknown", String(localized: "其他会话", bundle: .riffet), unknown)
        } else {
            for time in timeGroups(recent) { group("time." + time.title, time.title, time.items) }
        }
        return items
    }

    /// Maps each project ID to its display group: worktrees walk up to their origin project (with
    /// cycle protection). When `showArchived` is false, any archived node along the chain hides the
    /// checkout with its origin; when true, traversal continues through archived origins so their
    /// worktree sessions stay grouped under the archived origin (mirroring KMP `sidebarProjectMap`).
    private func resolvedProjectMap(_ projects: [Project], showArchived: Bool) -> [String: Project] {
        let byID = Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var resolved: [String: Project] = [:]
        resolved.reserveCapacity(projects.count)
        for project in projects {
            var current = project
            var visited: Set<String> = []
            var hidden = false
            while true {
                if !showArchived && current.archivedAt != nil {
                    hidden = true
                    break
                }
                visited.insert(current.id)
                guard let originID = current.worktree?.originProjectId,
                      let origin = byID[originID] else { break }
                if visited.contains(origin.id) {
                    current = project
                    break
                }
                current = origin
            }
            if !hidden {
                resolved[project.id] = current
            }
        }
        return resolved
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
        UserDefaults.standard.set(Array(collapsedProjects), forKey: preferenceKey + "collapsedProjects")
    }
    /// What the new-session page does not offer: files, changes and the terminal live there.
    @ViewBuilder private func projectLinks(_ project: Project) -> some View {
        // Both open the Git page on their view, so its tabs, bar and refresh are the same from here.
        NavigationLink { ProjectChangesView(workbench: workbench, project: project, tab: .checkpoints) } label: { Text(gitText("Checkpoints")) }
        NavigationLink { ProjectChangesView(workbench: workbench, project: project, tab: .worktrees) } label: { Text(gitText("Worktrees")) }
    }
}

/// Project group header row: collapses to one line with its count, remembers the choice,
/// supports pinning non-system projects, and shows an unread marker while collapsed
/// (`waiting`/`running` sessions are already lifted into their own top sections).
private struct ProjectHeaderRow: View {
    let project: Project
    let count: Int
    let collapsed: Bool
    let unreadCount: Int
    /// The list's first heading: the chips above already leave its gap.
    var first = false
    let actions: SessionRowActions
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                .riffetFont(.caption, weight: .semibold)
                .frame(width: 12)
            Text(project.name).lineLimit(1)
            if project.pinnedAt != nil {
                Image(systemName: "pin")
                    .riffetFont(.caption)
                    .foregroundStyle(palette.fg4)
                    .accessibilityHidden(true)
            }
            Text("\(count)")
            Spacer(minLength: 0)
            if collapsed {
                collapsedIndicators
            }
        }
        .riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg)
        // On the group titles' edges and rhythm.
        .padding(.horizontal, RiffetMetrics.pageInset).padding(.top, first ? 0 : RiffetMetrics.groupGap * 2).padding(.bottom, RiffetMetrics.floatingGap / 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { actions.toggleProject(project.id) }
        .contextMenu {
            if project.system == nil {
                Button(
                    project.pinnedAt == nil ? String(localized: "置顶项目", bundle: .riffet) : String(localized: "取消置顶", bundle: .riffet),
                    systemImage: project.pinnedAt == nil ? "pin" : "pin.slash"
                ) {
                    actions.toggleProjectPin(project)
                }
            }
        }
        .listRowInsets(EdgeInsets())
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(accessibilitySummary)
        .accessibilityValue(collapsed ? String(localized: "已折叠", bundle: .riffet) : String(localized: "已展开", bundle: .riffet))
    }

    @ViewBuilder private var collapsedIndicators: some View {
        if unreadCount > 0 {
            HStack(spacing: 4) {
                RiffetStatusDot(state: .unread, size: 6)
                Text("\(unreadCount)").riffetFont(.caption).foregroundStyle(palette.accent).monospacedDigit()
            }
            .accessibilityHidden(true)
        }
    }

    private var accessibilitySummary: String {
        let base = String(localized: "\(project.name)，\(count) 个会话", bundle: .riffet)
        if collapsed && unreadCount > 0 {
            return String(localized: "\(base)，\(unreadCount) 个未读", bundle: .riffet)
        }
        return base
    }
}

/// One session of the task list. `List` builds this value for every session on every pass over the
/// list and runs its body only for the rows on screen, so the button, its swipe actions and its menu
/// are made here rather than in the list's `ForEach` (ios-performance.md §2.4).
private struct SessionRow: View {
    let session: Session
    let workbench: Workbench
    let openSessionID: String?
    let showsProject: Bool
    let actions: SessionRowActions
    var sidebar = false

    var body: some View {
        Button { actions.open(.session(session.id, session.state == .waiting)) } label: {
            SessionRowLabel(session: session, workbench: workbench, openSessionID: openSessionID, showsProject: showsProject, sidebar: sidebar)
        }
        .buttonStyle(RiffetRowPressStyle(radius: 10))
        .contentShape(.hoverEffect, RoundedRectangle(cornerRadius: 10, style: .continuous))
        .hoverEffect(.highlight)
        .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
        .accessibilityIdentifier("session.\(session.id)")
        .accessibilityAddTraits(openSessionID == session.id ? .isSelected : [])
        // Each in a view of its own: `List` runs this body for every session to count its rows, and the
        // buttons are only needed for a row on screen or a menu that opens.
        .swipeActions(edge: .leading, allowsFullSwipe: false) { SessionRowSwipe(session: session, workbench: workbench, edge: .leading) }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) { SessionRowSwipe(session: session, workbench: workbench, edge: .trailing) }
        .contextMenu { SessionRowMenu(session: session, workbench: workbench, actions: actions) } preview: { SessionRowPreview(session: session, workbench: workbench) }
    }
}

private struct SessionRowSwipe: View {
    let session: Session
    let workbench: Workbench
    let edge: HorizontalEdge
    @Environment(\.palette) private var palette
    var body: some View {
        if edge == .leading {
            Button(session.pinnedAt == nil ? "置顶" : "取消置顶", systemImage: "pin") { Task { await workbench.update(session, pinned: session.pinnedAt == nil) } }.tint(palette.accent)
        } else {
            Button(session.archivedAt == nil ? "归档" : "恢复", systemImage: "archivebox") { Task { await workbench.update(session, archived: session.archivedAt == nil) } }.tint(palette.fg3)
        }
    }
}

private struct SessionRowMenu: View {
    let session: Session
    let workbench: Workbench
    let actions: SessionRowActions
    var body: some View {
        Section {
            Button("重命名", systemImage: "pencil") { actions.rename(session) }
            Button("编辑标签", systemImage: "tag") { actions.tag(session) }
            Button(session.pinnedAt == nil ? "置顶" : "取消置顶", systemImage: session.pinnedAt == nil ? "pin" : "pin.slash") { Task { await workbench.update(session, pinned: session.pinnedAt == nil) } }
            Button(session.archivedAt == nil ? "归档" : "恢复", systemImage: session.archivedAt == nil ? "archivebox" : "arrow.uturn.backward") { Task { await workbench.update(session, archived: session.archivedAt == nil) } }
        }
        // Deleting is its own group, last (mobile.md §1.1).
        if workbench.homeList.canDeleteSessions {
            Section {
                Button("删除…", systemImage: "trash", role: .destructive) { Task { await workbench.requestDeletion(session) } }.disabled(workbench.deletionLoading != nil)
            }
        }
    }
}

/// What a long press lifts above the menu: which conversation it is, with all of its title (mobile.md §1.1).
private struct SessionRowPreview: View {
    let session: Session
    let workbench: Workbench
    @Environment(\.palette) private var palette

    var body: some View {
        let name = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        HStack(alignment: .top, spacing: RiffetMetrics.groupGap) {
            SessionMark(agent: session.agentID, taskStatus: session.workItemId.flatMap { id in workbench.homeList.workItems?.first { $0.id == id } }?.status,
                        running: session.state.isActive && session.state != .waiting, cutout: palette.bg)
                .environment(\.agentServer, workbench.serverOf(session.id))
            VStack(alignment: .leading, spacing: 2) {
                Text(name).riffetFont(.headline).foregroundStyle(palette.fg).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                Text(meta).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(RiffetMetrics.pageInset)
        .frame(width: RiffetMetrics.contextPreviewWidth, alignment: .leading)
        .background(palette.bg)
    }

    /// Agent · project · how long ago.
    private var meta: String {
        let project = workbench.homeList.projects.first { $0.id == session.projectId }?.name
        let ago = ServerTime.date(SidebarModelKt.activityAt(session: session))
            .map { $0.formatted(.relative(presentation: .named, unitsStyle: .wide).locale(AppLocalization.shared.locale)) }
        return [workbench.agentLabel(session.agentID), project, ago].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// What a row does, handed to every row as one object: closures as row properties would be new on
/// each pass, so every row on screen would count as changed (ios-performance.md §2.3).
private final class SessionRowActions {
    var open: (MobileRoute) -> Void = { _ in }
    var rename: (Session) -> Void = { _ in }
    var tag: (Session) -> Void = { _ in }
    var toggleProject: (String) -> Void = { _ in }
    var toggleProjectPin: (Project) -> Void = { _ in }
}

/// What a task-list row shows. Its body runs only for rows on screen.
private struct SessionRowLabel: View {
    let session: Session
    let workbench: Workbench
    /// The session open beside the list on a wide window.
    let openSessionID: String?
    let showsProject: Bool
    var sidebar = false
    @Environment(\.palette) private var palette

    var body: some View {
        // A running row's minutes move on, on the minute it started; its spoken label with them.
        if !sidebar, session.state.isActive, session.state != .waiting, task == nil {
            TimelineView(.periodic(from: ServerTime.date(session.activeSince) ?? .now, by: 60)) { context in label(at: context.date) }
        } else {
            label(at: .now)
        }
    }

    @ViewBuilder private func label(at now: Date) -> some View {
        let name = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        let time = timeText(session)
        let serverBadge = HomeServersKt.serverBadgeFor(objectId: session.id, list: workbench.homeList)
        let open = openSessionID == session.id
        let unseen = !open && SidebarModelKt.isDoneUnseen(session: session)
        let running = session.state.isActive && session.state != .waiting
        HStack(spacing: RiffetMetrics.groupGap) {
            Group {
                if sidebar { AgentGlyph(agent: session.agentID, size: RiffetMetrics.pageInset) }
                else { SessionMark(agent: session.agentID, taskStatus: task?.status, running: running, cutout: open ? palette.bgActive : palette.bg) }
            }.environment(\.agentServer, workbench.serverOf(session.id))
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: RiffetMetrics.floatingGap) {
                    Text(name)
                        .riffetFont(sidebar ? .body : .label, weight: sidebar ? nil : (unseen ? .medium : .regular))
                        .foregroundStyle(session.archivedAt == nil ? palette.fg : palette.fg2).lineLimit(1)
                    Spacer(minLength: 0)
                    if !sidebar, let serverBadge {
                        if serverBadge.multiPeer || serverBadge.offline {
                            Text(serverBadge.offline ? "\(serverBadge.alias) · \(String(localized: "离线", bundle: .riffet))" : serverBadge.alias)
                                .riffetFont(.caption)
                                .foregroundStyle(serverBadge.offline ? palette.danger : palette.fg3)
                                .lineLimit(1)
                        } else {
                            Image(systemName: "link")
                                .riffetFont(.caption)
                                .foregroundStyle(palette.fg3)
                        }
                    }
                    if unseen {
                        RiffetStatusDot(state: .unread, size: sidebar ? 6 : RiffetMetrics.floatingGap)
                            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 6 }
                    }
                    if sidebar && session.state == .waiting {
                        Text(String(localized: "等待你", bundle: .riffet)).riffetFont(.caption, weight: .medium).foregroundStyle(palette.warning)
                    } else if sidebar && session.state.isActive {
                        RunningArc(color: palette.accent)
                            .frame(width: RiffetMetrics.terminalInset * 2, height: RiffetMetrics.terminalInset * 2)
                    } else {
                        Text(time).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit().fixedSize()
                    }
                }
                if !sidebar { subtitleLine(at: now) }
            }
        }
        .padding(.horizontal, RiffetMetrics.floatingGap).padding(.vertical, sidebar ? 10 : RiffetMetrics.floatingGap / 2)
        .frame(maxWidth: .infinity, minHeight: sidebar ? RiffetMetrics.hitTarget : RiffetMetrics.sessionRowHeight, alignment: .leading)
        .background(open ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([name, status(now: now)?.word ?? session.state.label, time].filter { !$0.isEmpty }.joined(separator: "，"))
    }

    /// The task this conversation works on (`Session.workItemId`): its status rides on the mark.
    private var task: WorkItemSummary? {
        guard let id = session.workItemId else { return nil }
        return workbench.homeList.workItems?.first { $0.id == id }
    }

    /// After the status word: why it failed, else where it runs, or under a project's own heading the Agent.
    func detail(_ session: Session) -> String {
        if failedUnseen(session), let reason = session.error?.split(whereSeparator: \.isNewline).first.map(String.init), !reason.isEmpty { return reason }
        if showsProject { return displayProjectName(for: session.projectId) ?? String(localized: "项目", bundle: .riffet) }
        return workbench.agentLabel(session.agentID)
    }
    /// Walks worktree chains up to their origin project so worktree sessions show the origin's name.
    private func displayProjectName(for projectID: String) -> String? {
        let projects = workbench.homeList.projects
        guard var current = projects.first(where: { $0.id == projectID }) else { return nil }
        var visited: Set<String> = [current.id]
        while let originID = current.worktree?.originProjectId,
              let origin = projects.first(where: { $0.id == originID }),
              visited.insert(origin.id).inserted {
            current = origin
        }
        return current.name
    }
    /// Today the clock, yesterday its name, within a week the weekday, else month/day.
    func timeText(_ session: Session) -> String { sessionRowTime(SidebarModelKt.activityAt(session: session)) }
    /// A failure is called out until it is seen; after that the conversation tells it, and the row
    /// reads like any other (docs/design/DECISIONS.md 2026-11-17).
    func failedUnseen(_ session: Session) -> Bool {
        session.state == .failed && openSessionID != session.id && SidebarModelKt.isDoneUnseen(session: session)
    }
    @ViewBuilder private func subtitleLine(at now: Date) -> some View {
        let status = status(now: now)
        let detail = detail(session)
        Group {
            if let status {
                Text(status.word).fontWeight(status.tone == nil ? nil : .medium).foregroundStyle(status.tone ?? palette.fg3)
                    + Text(verbatim: detail.isEmpty ? "" : " · ").foregroundStyle(palette.fg4) + Text(detail)
            } else {
                Text(detail)
            }
        }
        .riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
    }
    /// What the second line leads with (Android `rowStatus`): waiting, an unseen failure, the task's status, how long
    /// it has run. Only what needs the reader takes a colour (`tone`, the word at 500): waiting, a failure, a task
    /// to review. A row that is none of these has no word.
    func status(now: Date) -> (word: String, tone: Color?)? {
        if session.state == .waiting { return (String(localized: "等待你", bundle: .riffet), palette.warning) }
        if failedUnseen(session) { return (String(localized: "失败", bundle: .riffet), palette.danger) }
        if let task { return (TaskStatusIcon.label(task.status), task.status == "review" ? palette.warning : nil) }
        if session.state.isActive { return (runningFor(session, now: now), nil) }
        return nil
    }
    /// 「运行 12 分钟」 from when the session went active; the state's word for a server that does not say when.
    func runningFor(_ session: Session, now: Date = .now) -> String {
        guard let since = ServerTime.date(session.activeSince) else { return session.state.label }
        let minutes = max(0, Int(now.timeIntervalSince(since) / 60))
        if minutes < 1 { return String(localized: "刚开始", bundle: .riffet) }
        if minutes < 60 { return String(localized: "运行 \(minutes) 分钟", bundle: .riffet) }
        if minutes < 1_440 { return String(localized: "运行 \(minutes / 60) 小时", bundle: .riffet) }
        return String(localized: "运行 \(minutes / 1_440) 天", bundle: .riffet)
    }
}

/// A navigation action a page hands to a child view as one object across passes.
final class RouteAction {
    var run: (MobileRoute) -> Void = { _ in }
}

/// One row of the task list: a group heading, a project heading or a session.
private enum HomeListItem: Identifiable {
    case header(String, String, count: Int, first: Bool)
    case project(Project, count: Int, collapsed: Bool, unreadCount: Int, first: Bool)
    case session(Session)
    case approval(ServerApproval)
    var id: String {
        switch self {
        case let .header(key, _, _, _): "header." + key
        case let .project(project, _, _, _, _): "project." + project.id
        case let .session(session): session.id
        case let .approval(entry): "approval." + entry.serverId + "|" + entry.approval.key
        }
    }
}

/// The list's sessions in display order, sorted once per list rather than on every pass of the page:
/// this page re-evaluates on every list update, filter and keystroke in its search (ios-performance.md §2.1).
final class SessionOrder {
    /// Held, so a later list can never be mistaken for it.
    private var source: SessionListState?
    private var sorted: [Session] = []
    func sorted(_ list: SessionListState) -> [Session] {
        if list !== source { source = list; sorted = SessionOrderKt.sortSessions(sessions: list.sessions) }
        return sorted
    }
}
