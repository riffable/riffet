import SwiftUI
import RiffetKit

enum MobileRoute: Hashable { case session(String, Bool), member(String), approval(String, String) } // approval: server id, `pluginId/id`

/// The tabs, in the bar's order. A launch opens the one chosen in 设置 → 交互与输入; 新会话 until then.
/// Pushes or pops a called session on the active tab's root `NavigationStack` so phone back-swipe,
/// iPad sidebar highlight, iPad back button, and session-deletion pruning stay in sync.
struct SessionNavigator {
    var open: (String) -> Void = { _ in }
    var canGoBack = false
    var goBack: () -> Void = {}
}

private struct SessionNavigatorKey: EnvironmentKey {
    static let defaultValue = SessionNavigator()
}

extension EnvironmentValues {
    var sessionNavigator: SessionNavigator {
        get { self[SessionNavigatorKey.self] }
        set { self[SessionNavigatorKey.self] = newValue }
    }
}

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
    // The selection is @State: the tab bar reads it back in the same update that a tap writes it. Kept in scene
    // storage alone, a tap read back the old tab once, so the tab bar went back to it and then on to the new one:
    // the page tapped to appeared, was torn down and built again, and the selection played twice. Scene storage
    // keeps it across this root being rebuilt (new workbench, scene restoration). The `.tag` on each tab below is
    // load-bearing, not decoration: without tags TabView loses the selection on any redraw driven by a global
    // observable change.
    @State private var tabRaw = RootTab.launch.rawValue
    @SceneStorage("riffet.root-tab") private var storedTab = RootTab.launch.rawValue
    @State private var restoredTab = false
    /// Tabs mounted so far: cold start mounts ONLY the active tab (matching Android `RiffetRetainedTabPager`),
    /// warming the remaining tabs after `IOSTempo` content-drawn so steady-state tab switches never rebuild.
    @State private var mountedTabs: Set<RootTab> = []
    @State private var newPath: [MobileRoute] = []
    @State private var assistantPath: [MobileRoute] = []
    @State private var taskPath: [MobileRoute] = []
    @State private var padInboxOpen = false
    @State private var padInboxPath: [MobileRoute] = []
    @State private var openFromList = RouteAction()
    @State private var teamNavigator = TeamNavigator()
    @State private var teamRoot = TeamRootRequest()
    /// Bumped when the current Tasks tab is tapped again; the list scrolls to its top.
    @State private var tasksScrollTop = 0
    private var currentTab: RootTab { RootTab(rawValue: tabRaw) ?? .newTask }
    private var tabSelection: Binding<RootTab> {
        Binding(get: { currentTab }, set: { value in
            if value == currentTab, value == .tasks { tasksScrollTop += 1 }
            tabRaw = value.rawValue
        })
    }
    /// The server has team members: the 助理 tab is 团队.
    private var teamTab: Bool { workbench?.hasTeamMembers == true }
    /// What the pages of the 团队 stack open, bound to this stack's path on each pass.
    private var refreshedTeamNavigator: TeamNavigator {
        teamNavigator.open = { assistantPath.append(.session($0, false)) }
        teamNavigator.popToRoot = { assistantPath = [] }
        teamNavigator.switchMember = { openMember($0) }
        return teamNavigator
    }
    /// The 团队 tab's root: a member's conversation the app was asked to open, and the tablet's member pages.
    private var refreshedTeamRoot: TeamRootRequest {
        teamRoot.push = { assistantPath = [.session($0, true)] }
        teamRoot.openMember = { assistantPath.append(.member($0)) }
        return teamRoot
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
                                       new: { startNew() }, team: openTeam, inbox: openInbox)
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
                .onChange(of: tabRaw) { _, tab in
                    pad.inspectorOpen = false
                    storedTab = tab
                    if let parsed = RootTab(rawValue: tab) { mountedTabs.insert(parsed) }
                    IOSTempo.shared.noteTabSwitch()
                }
                .perfTabProbe($tabRaw, onPop: {
                    newPath = []
                    assistantPath = []
                    taskPath = []
                })
                .onAppear {
                    mountedTabs.insert(currentTab)
                    CATransaction.begin()
                    CATransaction.setCompletionBlock {
                        Task { @MainActor in
                            IOSTempo.shared.markContentDrawn()
                            // Staged warmup of inactive root tabs after cold-start TTID/TTFD settles.
                            for tab in RootTab.allCases where !mountedTabs.contains(tab) {
                                IOSTempo.shared.afterContentDrawn("warm-tab.\(tab.rawValue)") {
                                    mountedTabs.insert(tab)
                                }
                            }
                        }
                    }
                    CATransaction.commit()
                    #if DEBUG || RIFFET_BENCHMARK
                    LaunchClock.markFirstFrame()
                    PerfSuite.attachWorkbench(workbench)
                    #endif
                    guard !restoredTab else { return }
                    restoredTab = true
                    var transaction = Transaction()
                    transaction.disablesAnimations = true
                    withTransaction(transaction) {
                        // As the width change above does: a tablet shows 设置 as a sheet over 新会话, never as a tab.
                        if layout.isTablet && storedTab == RootTab.settings.rawValue {
                            tabRaw = RootTab.newTask.rawValue
                            pad.settingsOpen = true
                        } else {
                            tabRaw = RootTab(rawValue: storedTab)?.rawValue ?? RootTab.newTask.rawValue
                        }
                        mountedTabs.insert(RootTab(rawValue: tabRaw) ?? .newTask)
                    }
                }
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
                .sheet(isPresented: $padInboxOpen, onDismiss: { padInboxPath = [] }) {
                    if let workbench {
                        NavigationStack(path: $padInboxPath) {
                            InboxView(
                                workbench: workbench,
                                onOpenSession: { id, focusApproval in padInboxPath.append(.session(id, focusApproval)) },
                                onOpenApproval: { entry in padInboxPath.append(.approval(entry.serverId, entry.approval.key)) }
                            )
                            .navigationDestination(for: MobileRoute.self) { destination($0) }
                        }
                    }
                }
        }
    }

    /// No stack around it: the right column owns one, and an outer stack would take its pushes over the whole sheet.
    private func padSettings() -> some View {
        SettingsView(workbench: workbench, tablet: true)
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

    private func openInbox() {
        pad.sidebarOpen = false
        pad.inspectorOpen = false
        padInboxOpen = true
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
        let teamBadge = workbench?.teamBadgeCount ?? 0
        let tasksBadge = (workbench?.tasksBadgeCount ?? 0) + (workbench?.plugins.waitingApprovals ?? 0)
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
                    if mountedTabs.contains(.assistant) || currentTab == .assistant {
                        if let workbench {
                            if teamTab {
                                TeamTab(workbench: workbench, request: refreshedTeamRoot)
                                    .id(HeldIdentity(workbench))
                            }
                            else { AssistantRootView(workbench: workbench, onOpenSession: { assistantPath.append(.session($0, false)) }) }
                        }
                        else { NeedsServerView().navigationTitle(RootTab.assistant.title(team: teamTab)).navigationBarTitleDisplayMode(.inline).background(TabBarVisibility(hidden: false)) }
                    } else {
                        palette.bg.ignoresSafeArea()
                    }
                }
                    .navigationDestination(for: MobileRoute.self) { destination($0) }
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: teamTab ? "person.2" : "sparkles").environment(\.symbolVariants, .none).accessibilityLabel(RootTab.assistant.title(team: teamTab)) }
            .tag(RootTab.assistant)
            .badge(teamBadge)
            NavigationStack(path: $taskPath) {
                taskList
                    .background(TabBarVisibility(hidden: false))
                    .navigationDestination(for: MobileRoute.self) { destination($0) }
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: "checklist").environment(\.symbolVariants, .none).accessibilityLabel(RootTab.tasks.title) }
            .tag(RootTab.tasks)
            .badge(tasksBadge)
            NavigationStack {
                if mountedTabs.contains(.settings) || currentTab == .settings {
                    SettingsView(workbench: workbench)
                } else {
                    palette.bg.ignoresSafeArea()
                }
            }
            .riffetToastHost()
            .tint(palette.accent)
            .tabItem { Image(systemName: "gearshape").environment(\.symbolVariants, .none).accessibilityLabel(RootTab.settings.title) }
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
        .environment(\.sessionNavigator, sessionNavigator)
        .modifier(RootWorkbenchObservers(
            workbench: workbench,
            stackTop: stackTop,
            onRemoved: { ids in
                let gone: (MobileRoute) -> Bool = { if case let .session(id, _) = $0 { ids.contains(id) } else { false } }
                newPath.removeAll(where: gone)
                assistantPath.removeAll(where: gone)
                taskPath.removeAll(where: gone)
            }
        ))
        .onChange(of: model.pendingSessionID) { _, _ in consumeNavigation() }
        .onChange(of: model.pendingPrompt) { _, _ in consumeNavigation() }
        .onChange(of: model.pendingHome) { _, _ in consumeNavigation() }
        .onChange(of: model.pendingApproval) { _, _ in consumeNavigation() }
    }
    @ViewBuilder private var taskList: some View {
        if let workbench {
            if mountedTabs.contains(.tasks) || currentTab == .tasks {
                // The action is refreshed each pass and handed over as the same object, so a push does not
                // count as a change to the list: a closure would, and the list body would run again.
                SessionHomeView(workbench: workbench, scrollToTop: tasksScrollTop, onOpen: phoneActions, isTabVisible: currentTab == .tasks && taskPath.isEmpty)
            } else {
                palette.bg.ignoresSafeArea()
            }
        } else {
            NeedsServerView().navigationTitle(RootTab.tasks.title).toolbarTitleDisplayMode(.inline)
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
    private var sessionNavigator: SessionNavigator {
        let canBack: Bool = switch currentTab {
        case .newTask: newPath.count > 1
        case .assistant: assistantPath.count > 1
        case .tasks: taskPath.count > 1
        case .settings: false
        }
        return SessionNavigator(
            open: { id in
                let route = MobileRoute.session(id, false)
                pad.inspectorOpen = false
                switch currentTab {
                case .newTask: newPath.append(route)
                case .assistant: assistantPath.append(route)
                case .tasks: taskPath.append(route)
                case .settings: tabRaw = RootTab.tasks.rawValue; taskPath = [route]
                }
            },
            canGoBack: canBack,
            goBack: {
                pad.inspectorOpen = false
                switch currentTab {
                case .newTask: if newPath.count > 1 { newPath.removeLast() }
                case .assistant: if assistantPath.count > 1 { assistantPath.removeLast() }
                case .tasks: if taskPath.count > 1 { taskPath.removeLast() }
                case .settings: break
                }
            }
        )
    }
    private func consumeNavigation() {
        guard let workbench else { return }
        if model.pendingHome { tabRaw = RootTab.tasks.rawValue; taskPath = []; model.pendingHome = false }
        if let open = model.pendingApproval { tabRaw = RootTab.tasks.rawValue; taskPath = [.approval(open.serverID, open.key)]; model.pendingApproval = nil }
        if let id = model.pendingSessionID {
            // The assistant's conversation is its tab, not a page of 任务.
            if workbench.teamMembers != nil, let session = workbench.listedSession(id), workbench.member(of: session) != nil {
                tabRaw = RootTab.assistant.rawValue
                // A member's root conversation is the tab itself: it rests there rather than pushing it a second time.
                if teamTab, let target = TeamTab.root(of: session, in: workbench) { assistantPath = []; teamRoot.target = target }
                else { assistantPath = [.session(id, true)] }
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

/// Observes transient workbench events (`deletion`, `removal`, `error`) outside `RiffetRootView.body`
/// so they never trigger a full 4-tab rebuild (docs/guide/ios-performance.md §2.3).
private struct RootWorkbenchObservers: ViewModifier {
    let workbench: Workbench?
    let stackTop: MobileRoute?
    let onRemoved: (Set<String>) -> Void
    @State private var deletionShown = false
    @State private var deletionConfirmed = false

    private var deletionTitle: String {
        guard let session = workbench?.deletion?.session else { return "" }
        let name = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        return String(localized: "删除会话「\(name)」？", bundle: .riffet)
    }

    private func deletionSummary(_ request: SessionDeletion) -> String {
        let effects = request.preview.effects
        var parts = [String(localized: "所有设备都会移除，无法恢复。项目文件和 CLI 历史保留。", bundle: .riffet)]
        if effects.discussions > 0 { parts.append(String(localized: "同时删除 \(Int(effects.discussions)) 个侧边聊天。", bundle: .riffet)) }
        if effects.schedules > 0 { parts.append(String(localized: "\(Int(effects.schedules)) 个定时计划继续运行。", bundle: .riffet)) }
        return parts.joined(separator: " ")
    }

    private var presentsOperationError: Bool {
        guard let workbench, workbench.error != nil else { return false }
        if case let .session(id, _) = stackTop,
           workbench.selected?.id != id,
           workbench.listedSession(id) == nil { return false }
        return true
    }

    func body(content: Content) -> some View {
        content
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
                onRemoved(ids)
            }
            .onChange(of: workbench?.error) { _, error in
                guard let error, presentsOperationError else { return }
                RiffetToastCenter.shared.error(error)
                workbench?.error = nil
            }
    }
}
