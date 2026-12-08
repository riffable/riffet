import SwiftUI
import RiffetKit

/// The conversation's details panel (mobile.md §2.7): its destinations, what is running, the facts,
/// the small actions and delete. Opens as a sheet from the conversation's title.
struct ConversationDetails: View {
    let workbench: Workbench
    let session: Session
    let catalog: NativeBackendCatalogEntry?
    let connectionStatus: ConversationStatus?
    let supportsTerminal: Bool
    /// Set for the assistant's main conversation: its setup rows, a fixed title, no code or list actions.
    var assistant: AssistantSetup? = nil
    /// The team member the conversation belongs to: its head, setup rows, conversations and facts lead the panel.
    var member: AgentMember? = nil
    let find: () -> Void
    let openTerminal: () -> Void
    let rename: () -> Void
    /// Holds an action for the conversation to run when this sheet has been dismissed.
    let afterClose: (@escaping () -> Void) -> Void
    var embedded = false
    var docked = false
    var dismissPane: () -> Void = {}
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var destination: Destination?
    @State private var stopping: Item?
    @State private var memberRoute: MemberRoute?
    @Binding var paneSubagent: ConversationSubagentRoute?
    @State private var fullScreenSubagent: Item?
    @State private var ownSetup = AssistantSetup()
    @Environment(\.teamNavigator) private var navigator

    private enum Destination: Hashable { case files, changes, all }

    /// A running sub-agent or background task, drawn as one row.
    private struct Item: Identifiable {
        let id: String
        let name: String
        let state: RiffetStatusDot.State
        let running: Bool
        let subagent: SubagentEntry?
        let task: NativeActivity?
        let warning: String?
        let canStop: Bool
    }

    private var current: Session { workbench.selected?.id == session.id ? workbench.selected ?? session : session }
    private var project: Project? { workbench.project(current.projectId) }
    /// Anything in the assistant's directory is not code work.
    private var inAssistant: Bool { assistant != nil || project?.isAssistant == true }
    /// The member's setup: the page's own when it passed one, else read for this panel.
    private var memberSetup: AssistantSetup { assistant ?? ownSetup }
    private var items: [Item] {
        let subagents = workbench.subagentEntries
        let owned = Set(subagents.map(\.toolCallId))
        let tasks = workbench.dock.tasks
        let fromSubagents = subagents.map { entry -> Item in
            let task = tasks.first { $0.toolCallId == entry.toolCallId }
            let view = task.map { activityView(activity: $0, stopping: workbench.isStopping(activity: $0.id), nowMillis: 0) }
            return Item(id: "agent." + entry.toolCallId, name: entry.name,
                        state: entry.state == .running ? .running : entry.state == .failed ? .failed : .idle,
                        running: entry.state == .running, subagent: entry, task: task, warning: view?.stopWarning, canStop: view?.canStop == true)
        }
        let fromTasks = tasks.filter { $0.toolCallId.map { !owned.contains($0) } ?? true }.map { task -> Item in
            let view = activityView(activity: task, stopping: workbench.isStopping(activity: task.id), nowMillis: 0)
            return Item(id: "task." + task.id, name: view.subject ?? view.label,
                        state: view.running ? .running : task.status == .failed ? .failed : .idle,
                        running: view.running, subagent: nil, task: task, warning: view.stopWarning, canStop: view.canStop)
        }
        return (fromSubagents + fromTasks).sorted { $0.running && !$1.running }
    }
    private var stateLine: String {
        [current.state.label, connectionStatus?.badge?.text].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if embedded {
                VStack(spacing: 0) {
                    paneHeader
                    Group {
                        if let paneSubagent {
                            paneSubagent.page(workbench: workbench)
                                .environment(\.conversationReturnToMain, { self.paneSubagent = nil })
                        }
                        else if let memberRoute { memberPage(memberRoute) }
                        else if let destination { destinationPage(destination) }
                        else { detailsList }
                    }.frame(maxHeight: .infinity).riffetTypeBoundary()
                }
                .fullScreenCover(item: $fullScreenSubagent) { item in
                    NavigationStack {
                        subagentPage(item) { fullScreenSubagent = nil }
                            .toolbar {
                                ToolbarItem(placement: .cancellationAction) {
                                    Button(String(localized: "关闭", bundle: .riffet), systemImage: "xmark") { fullScreenSubagent = nil }
                                }
                            }
                    }
                }
            } else {
                NavigationStack {
                    detailsList
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .principal) {
                                if let member { MemberBarTitle(workbench: workbench, member: member, status: stateLine) }
                                else { RiffetBarTitle(title: assistant != nil ? String(localized: "个人助理", bundle: .riffet) : current.shownTitle, status: stateLine) }
                            }
                            ToolbarItem(placement: .topBarTrailing) {
                                Button { dismissDetails() } label: { Image(systemName: "xmark") }
                                    .accessibilityLabel(String(localized: "关闭", bundle: .riffet))
                            }
                        }
                        .navigationDestination(item: $memberRoute, destination: memberPage)
                        .navigationDestination(item: $destination, destination: destinationPage)
                }
            }
        }
        .confirmationDialog(stopping.map { String(localized: "停止「\($0.name)」？", bundle: .riffet) } ?? "",
                            isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
                            titleVisibility: .visible, presenting: stopping) { item in
            Button(String(localized: "停止", bundle: .riffet), role: .destructive) { stop(item) }
        } message: { Text($0.warning ?? "") }
        .environment(\.riffetPanelSheet, true)
        // Pages opened in here (变更, 文件) raise toasts the conversation's host would show under the sheet.
        .riffetToastHost()
        .task(id: member?.id) {
            guard let member, assistant == nil else { return }
            ownSetup.memberID = member.id; ownSetup.projectID = member.projectId
            await ownSetup.refresh(workbench.api)
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large]).presentationDragIndicator(.visible)
    }

    private var detailsList: some View {
        let current = current
        let items = items
        return RiffetList(sidebar: embedded) {
        if embedded {
            Section {
                VStack(spacing: RiffetMetrics.floatingGap) {
                    if let member { MemberAvatarView(workbench: workbench, member: member) }
                    else { AgentGlyph(agent: current.agentID, size: RiffetMetrics.avatar) }
                    Text(member?.name ?? current.shownTitle).riffetFont(.barTitle, weight: .medium).lineLimit(1)
                    Text(stateLine).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }
        }
        // A member's conversation: the title already names the member, so its own actions lead. 查找 alone
        // would be a card of one cell; it joins the low-frequency bar at the end instead.
        if let member { MemberActionBarSection(setup: memberSetup) { memberRoute = $0 } }
        if !findJoinsActions { Section { RiffetPaneActionBar(actions: destinations) } }
        if member == nil, let assistant { Section { AssistantSetupRows(workbench: workbench, setup: assistant) } }
        // The one fact about this conversation a reader cannot see elsewhere: a profile change
        // waiting for the agent to restart, else the server's informational notice.
        if workbench.status?.profilePending?.boolValue == true {
            RiffetNotice.section(.info, String(localized: "新配置将在后端重启后生效", bundle: .riffet))
        } else if workbench.status?.noticeLevel == "info" {
            RiffetNotice.section(.info, workbench.status?.notice)
        }
        if !items.isEmpty { progress(items) }
        if let member {
            MemberSessionsSection(workbench: workbench, member: member, currentID: current.id, go: { memberRoute = $0 }, open: { id in
                if id == current.id { dismissDetails() } else { close { navigator.open(id) } }
            })
        }
        Section { facts(current) }
        if let member { MemberFactRows(workbench: workbench, member: member, setup: memberSetup, showsAgent: false) { memberRoute = $0 } }
        Section { RiffetPaneActionBar(actions: smallActions(current) + (member.map { [memberPinAction(workbench, $0)] } ?? []) + (findJoinsActions ? destinations : [])) }
        if let member {
            MemberFooterSections(workbench: workbench, member: member, showsPin: false) { close { navigator.popToRoot() } }
        } else if workbench.list.canDeleteSessions {
            Section {
                // The server's preview of what goes with it is the confirmation, on the conversation.
                Button(role: .destructive) { let target = current; close { Task { await workbench.requestDeletion(target) } } } label: {
                    SettingsRowLabel(title: String(localized: "删除…", bundle: .riffet), tint: palette.danger).contentShape(Rectangle())
                }
                .riffetGroupedPress(first: true, last: true).disabled(workbench.deletionLoading != nil)
            }
        }
    }
    .accessibilityIdentifier("conversationInformationList")

    }

    private var paneHeader: some View {
        HStack(spacing: 0) {
            if destination != nil || memberRoute != nil || paneSubagent != nil {
                Button {
                    destination = nil; memberRoute = nil; paneSubagent = nil
                } label: { paneIcon("chevron.left") }
                    .accessibilityLabel(String(localized: "返回", bundle: .riffet))
            }
            Spacer()
            Menu {
                ForEach(smallActions(current)) { action in
                    Button(action.title, systemImage: action.symbol, action: action.action)
                }
            } label: { paneIcon("ellipsis") }
                .accessibilityLabel(String(localized: "更多", bundle: .riffet))
            if !docked {
                Button { dismissDetails() } label: { paneIcon("xmark") }
                    .accessibilityLabel(String(localized: "关闭", bundle: .riffet))
            }
        }
        .buttonStyle(RiffetDimPressStyle())
        .foregroundStyle(palette.fg)
        .padding(.horizontal, RiffetMetrics.floatingGap)
        .frame(minHeight: RiffetMetrics.hitTarget)
    }

    private func paneIcon(_ symbol: String) -> some View {
        Image(systemName: symbol).riffetFont(.barTitle)
            .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
            .contentShape(Rectangle())
    }

    @ViewBuilder private func memberPage(_ route: MemberRoute) -> some View {
        if let member {
            MemberRouteDestination(workbench: workbench, member: member, setup: memberSetup, route: route, currentID: current.id,
                                   open: { id in if id == current.id { dismissDetails() } else { close { navigator.open(id) } } })
        }
    }

    @ViewBuilder private func destinationPage(_ target: Destination) -> some View {
        switch target {
        case .files: if let project { ProjectFilesView(workbench: workbench, project: project) }
        case .changes: if let project { ProjectChangesView(workbench: workbench, project: project) }
        case .all: allItems
        }
    }

    @ViewBuilder private func subagentPage(_ item: Item, goBack: @escaping () -> Void) -> some View {
        if let entry = item.subagent {
            ConversationSubagentPage(workbench: workbench, sessionID: current.id, projectID: current.projectId,
                                     toolCallID: entry.toolCallId, title: entry.name, parentItems: nil)
                .environment(\.conversationReturnToMain, goBack)
        }
    }

    // MARK: Destinations and actions

    private var destinations: [RiffetPaneAction] {
        var result: [RiffetPaneAction] = []
        if current.agentID != AgentID.chat, project != nil, !inAssistant {
            result.append(.init(symbol: "point.3.connected.trianglepath.dotted", title: String(localized: "变更", bundle: .riffet)) { destination = .changes })
            result.append(.init(symbol: "folder", title: String(localized: "文件", bundle: .riffet)) { destination = .files })
        }
        if supportsTerminal, !inAssistant { result.append(.init(symbol: "terminal", title: String(localized: "终端", bundle: .riffet)) { close(openTerminal) }) }
        result.append(.init(symbol: "magnifyingglass", title: String(localized: "查找", bundle: .riffet)) { close(find) })
        return result
    }

    /// In a member's conversation the tools bar can be 查找 alone; then it goes with 归档 and 置顶.
    private var findJoinsActions: Bool { member != nil && destinations.count == 1 }

    private func smallActions(_ current: Session) -> [RiffetPaneAction] {
        let pinned = current.pinnedAt != nil, archived = current.archivedAt != nil
        var actions: [RiffetPaneAction] = []
        if !inAssistant {
            actions.append(.init(symbol: pinned ? "pin.slash" : "pin", title: pinned ? String(localized: "取消置顶", bundle: .riffet) : String(localized: "置顶", bundle: .riffet)) {
                Task { await workbench.update(current, pinned: !pinned) }
            })
            actions.append(.init(symbol: "pencil", title: String(localized: "重命名", bundle: .riffet)) { close(rename) })
        }
        actions.append(.init(symbol: archived ? "arrow.uturn.backward" : "archivebox", title: archived ? String(localized: "恢复", bundle: .riffet) : String(localized: "归档", bundle: .riffet)) {
            Task { await workbench.update(current, archived: !archived) }
        })
        return actions
    }

    /// Closes the panel, then runs what the conversation's menu would run, once the sheet is gone: an alert
    /// or dialog asked for while it is still leaving would not appear.
    private func close(_ action: @escaping () -> Void) {
        if embedded {
            if !docked { dismissPane() }
            action()
        } else {
            afterClose(action)
            dismiss()
        }
    }

    private func dismissDetails() {
        if embedded { dismissPane() } else { dismiss() }
    }

    // MARK: Running

    @ViewBuilder private func progress(_ items: [Item]) -> some View {
        let running = items.filter(\.running).count
        Section {
            ForEach(items.prefix(3)) { item in
                row(item, first: item.id == items.first?.id, last: items.count <= 3 && item.id == items.last?.id)
            }
            if items.count > 3 {
                Button { destination = .all } label: {
                    HStack(spacing: 8) {
                        Text(String(localized: "全部 \(items.count) 个", bundle: .riffet)).riffetFont(.body).foregroundStyle(palette.fg)
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg4)
                    }.contentShape(Rectangle())
                }.riffetGroupedPress(first: false, last: true)
            }
        } header: {
            RiffetSectionTitle(String(localized: "正在进行", bundle: .riffet), figure: running > 0 ? String(localized: "运行中 \(Int32(running)) / 共 \(Int32(items.count))", bundle: .riffet) : nil)
        }
        .accessibilityIdentifier("conversationSubagents")
    }

    @ViewBuilder private func row(_ item: Item, first: Bool, last: Bool) -> some View {
        let label = HStack(spacing: 10) {
            RiffetStatusDot(state: item.state)
            Text(item.name).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: 0)
        }
        Group {
            if let entry = item.subagent, embedded {
                Button {
                    if docked {
                        paneSubagent = ConversationSubagentRoute(sessionID: current.id, projectID: current.projectId,
                                                                 toolCallID: entry.toolCallId, title: entry.name)
                    } else { fullScreenSubagent = item }
                } label: { label }
                .riffetGroupedPress(first: first, last: last)
            } else if item.subagent != nil {
                NavigationLink { subagentPage(item, goBack: dismissDetails) } label: { label }
            } else { label }
        }
        .contextMenu { if item.canStop { Button(String(localized: "停止", bundle: .riffet), systemImage: "stop.circle", role: .destructive) { stopping = item } } }
        .swipeActions(edge: .trailing) { if item.canStop { Button(String(localized: "停止", bundle: .riffet)) { stopping = item }.tint(palette.danger) } }
    }

    private var allItems: some View {
        RiffetList {
            Section {
                ForEach(items) { item in
                    row(item, first: item.id == items.first?.id, last: item.id == items.last?.id)
                }
            }
        }
        .navigationTitle(String(localized: "正在进行", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
    }

    private func stop(_ item: Item) {
        guard let task = item.task else { return }
        Task { await workbench.stop(activity: task.id) }
    }

    // MARK: Facts

    @ViewBuilder private func facts(_ current: Session) -> some View {
        RiffetValueRow(label: "Agent", value: catalog?.label ?? workbench.agentLabel(current.agentID, serverID: workbench.serverOf(current.id)))
            .accessibilityIdentifier("sessionInformationAgent")
        if let profile = NativeConfigurationSummary.profile(catalog: catalog, profileID: current.backendProfileId) {
            RiffetValueRow(label: String(localized: "服务商", bundle: .riffet), value: profile)
        }
        RiffetValueRow(label: String(localized: "模型", bundle: .riffet), value: NativeConfigurationSummary.model(catalog: catalog, selection: current.model))
        let mode = NativeConfigurationSummary.modeTitle(current.mode, label: catalog?.capabilities.modes.first { $0.id == current.mode }?.label)
        RiffetValueRow(label: String(localized: "工作模式", bundle: .riffet), value: mode)
        if let approval = NativeConfigurationSummary.approval(status: workbench.status, agent: current.agentID, sessionApproval: current.approval) {
            let title = NativeConfigurationSummary.permissionTitle(approval, agent: current.agentID,
                                                                   label: catalog?.capabilities.permissions.first { $0.id == approval }?.label)
            RiffetValueRow(label: String(localized: "权限模式", bundle: .riffet), value: title)
        }
        if let project, !inAssistant {
            RiffetValueRow(label: String(localized: "项目", bundle: .riffet), value: project.name)
            RiffetValueRow(label: String(localized: "目录", bundle: .riffet), value: project.cwd, mono: true).accessibilityIdentifier("sessionInformationDirectory")
            if let branch = project.worktree?.branch { RiffetValueRow(label: String(localized: "分支", bundle: .riffet), value: branch, mono: true) }
        }
        if !current.tags.isEmpty, !inAssistant { RiffetValueRow(label: String(localized: "标签", bundle: .riffet), value: current.tags.map { "#" + $0 }.joined(separator: " ")) }
        RiffetValueRow(label: String(localized: "创建时间", bundle: .riffet), value: date(current.createdAt))
        RiffetValueRow(label: String(localized: "最近活动", bundle: .riffet), value: date(current.lastActivityAt ?? current.updatedAt))
        RiffetValueRow(label: String(localized: "会话 ID", bundle: .riffet), value: current.id, mono: true)
        if let nativeID = current.nativeSessionId ?? current.cursorSessionId {
            RiffetValueRow(label: String(localized: "Agent 会话 ID", bundle: .riffet), value: nativeID, mono: true)
        }
        RiffetValueRow(label: String(localized: "服务器", bundle: .riffet), value: workbench.baseURL.absoluteString, mono: true)
        NavigationLink { SessionOptionsView(workbench: workbench, session: current) } label: {
            SettingsRowLabel(title: String(localized: "会话选项", bundle: .riffet))
        }
    }

    private func date(_ value: String) -> String {
        ServerTime.date(value)?.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLocalization.shared.locale)) ?? value
    }
}
