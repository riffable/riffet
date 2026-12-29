import SwiftUI
import RiffetKit

/// The conversation's details panel (mobile.md §2.7, Android `SessionDetailsPane`): a centred identity head that folds
/// into the bar (on the sheet's material, no theme paper: ios.md §2.3), one row of destinations, the member's conversations, the subagents and background
/// tasks, the facts and a footnote. Everything rarer (pin, rename, archive, resume in a terminal, delete) is in the
/// bar's ⋯. A sheet from the conversation's title on a phone, closed by swiping it down; the inspector column on iPad.
struct ConversationDetails: View {
    let workbench: Workbench
    let session: Session
    let catalog: NativeBackendCatalogEntry?
    let slashCatalog: NativeSlashCatalog?
    let connectionStatus: ConversationStatus?
    let supportsTerminal: Bool
    /// Set for the assistant's main conversation: its setup rows, a fixed title, no code or list actions.
    var assistant: AssistantSetup? = nil
    /// The team member the conversation belongs to: its head, setup tiles, conversations and facts lead the panel.
    var member: AgentMember? = nil
    let find: () -> Void
    let openTerminal: () -> Void
    let rename: () -> Void
    /// Opens 在终端恢复 for the conversation.
    let resumeInTerminal: () -> Void
    /// Manual CLI resume for an inactive conversation (moved from the conversation top bar).
    var canResumeSession = false
    var resumeSession: () -> Void = {}
    /// Opens a called Agent session while preserving the caller conversation on the navigation stack.
    var openSession: (String) -> Void = { _ in }
    /// Holds an action for the conversation to run when this sheet has been dismissed.
    let afterClose: (@escaping () -> Void) -> Void
    var embedded = false
    var docked = false
    var dismissPane: () -> Void = {}
    /// Set on the 团队 tab's root, whose bar has no ⋯: what that menu held is offered here.
    var menuExtras: ConversationMenuExtras? = nil
    @State private var scheduledMessages = false
    @State private var sharing = false
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var destination: Destination?
    @State private var stopping: Item?
    @State private var editingMember = false
    @State private var memberRoute: MemberRoute?
    @State private var forkHandoff: ForkHandoffMode?
    @Binding var paneSubagent: ConversationSubagentRoute?
    @State private var fullScreenSubagent: Item?
    @State private var ownSetup = AssistantSetup()
    @State private var scroll = RiffetPaneScroll()
    /// The children the loaded window does not name, read once the conversation has earlier history.
    @State private var lanes: SubagentLanes?
    @State private var deletingMember = false
    /// The subagent opened from the phone's sheet, pushed in its stack.
    @State private var openedSubagent: SubagentTarget?
    @State private var marksSnapshot: (watch: MarksWatch, items: [RiffetKit.Mark])?
    @State private var showingContext = false
    @State private var compacting = false
    @State private var editingTaskStatus = false
    @State private var taskStatusBusy = false
    @Environment(\.teamNavigator) private var navigator

    private enum Destination: Hashable { case files, file(String), output(String), changes, options, subagents, tasks, calls }
    private struct SubagentTarget: Hashable { let id: String; let name: String }
    private struct MarksWatch: Hashable { let sessionID: String; let source: ObjectIdentifier? }

    /// A subagent or a background task, drawn as one row.
    private struct Item: Identifiable {
        let id: String
        let name: String
        var detail: String? = nil
        let status: RiffetPaneStatusMark.Status
        let subagent: SubagentEntry?
        let task: NativeActivity?
        let warning: String?
        let canStop: Bool
        var running: Bool { status == .running }
    }

    private var current: Session { workbench.selected?.id == session.id ? workbench.selected ?? session : session }
    private var project: Project? { workbench.project(current.projectId) }
    /// Anything in the assistant's directory is not code work.
    private var inAssistant: Bool { assistant != nil || project?.isAssistant == true }
    private var quickChat: Bool { current.agentID == AgentID.chat }
    private var linkedTask: WorkItemSummary? { current.workItemId.flatMap { workbench.homeListPresentation.workItemOf(workItemId: $0) } }
    private var calledSessions: [Session] { workbench.homeListPresentation.calledSessionsOf(callerId: current.id) }
    private var context: NativeContext? { !quickChat && workbench.selected?.id == session.id ? workbench.context : nil }
    private var marksWatch: MarksWatch { .init(sessionID: session.id, source: workbench.marks.map(ObjectIdentifier.init)) }
    /// The member's setup: the page's own when it passed one, else read for this panel.
    private var memberSetup: AssistantSetup { assistant ?? ownSetup }

    // MARK: Work

    /// The subagents: the loaded window's, then the earlier ones the conversation's lanes name (Android `earlierSubagents`).
    private var subagents: [Item] {
        let loaded = workbench.subagentEntries
        let tasks = workbench.dock.tasks
        var known = Set(loaded.map(\.toolCallId))
        let working = Set(tasks.compactMap(\.toolCallId))
        var entries = loaded
        if let lanes, lanes.sessionId == current.id {
            for lane in lanes.lanes {
                let boundID = lane.lane.hasPrefix("sub:") ? String(lane.lane.dropFirst("sub:".count)).nilIfEmpty : nil
                guard let id = boundID ?? lane.toolCallId?.nilIfEmpty, known.insert(id).inserted else { continue }
                let type = lane.subagentType?.trimmingCharacters(in: .whitespaces).nilIfEmpty
                let name = lane.title?.trimmingCharacters(in: .whitespaces).nilIfEmpty ?? type ?? "subagent"
                let running = working.contains(id) || lane.toolCallId.map { working.contains($0) } == true
                entries.append(SubagentEntry(toolCallId: id, name: name, detail: type == name ? nil : type,
                                             state: running ? .running : .done))
            }
        }
        return entries.map { entry in
            let task = tasks.first { $0.toolCallId == entry.toolCallId }
            let view = task.map { activityView(activity: $0, stopping: workbench.isStopping(activity: $0.id), nowMillis: 0) }
            return Item(id: "agent." + entry.toolCallId, name: entry.name, detail: entry.detail,
                        status: entry.state == .running ? .running : entry.state == .failed ? .failed : .done,
                        subagent: entry, task: task, warning: view?.stopWarning, canStop: view?.canStop == true)
        }
    }

    /// The live background tasks that are not one of the subagents.
    private var tasks: [Item] {
        let owned = Set(workbench.subagentEntries.map(\.toolCallId))
        return workbench.dock.tasks.filter { $0.toolCallId.map { !owned.contains($0) } ?? true }.map { task in
            let view = activityView(activity: task, stopping: workbench.isStopping(activity: task.id), nowMillis: 0)
            return Item(id: "task." + task.id, name: view.subject ?? view.label, detail: view.stats,
                        status: view.running ? .running : task.status == .failed ? .failed : .done,
                        subagent: nil, task: task, warning: view.stopWarning, canStop: view.canStop)
        }
    }

    // MARK: Head

    private var title: String {
        if let member { return member.name }
        if assistant != nil { return String(localized: "个人助理", bundle: .riffet) }
        return current.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : current.shownTitle
    }

    /// 状态 · 模型, or the member's 职责.
    private var subtitle: String {
        if let role = member?.description_, !role.isEmpty { return role }
        let model = (current.model ?? catalog?.defaultModel)?.isEmpty == false
            ? NativeConfigurationSummary.model(catalog: catalog, selection: current.model) : nil
        let agent = assistant == nil ? workbench.agentLabel(current.agentID, serverID: workbench.serverOf(current.id)) : nil
        return [current.state.label, connectionStatus?.badge?.text, model ?? agent].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    @ViewBuilder private func mark(folded: Bool) -> some View {
        if let member {
            MemberAvatarView(workbench: workbench, member: member, size: folded ? RiffetSidePanes.barMark : RiffetSidePanes.avatar)
        } else {
            AgentGlyph(agent: current.agentID, size: folded ? RiffetSidePanes.barMark : RiffetSidePanes.mark)
                .environment(\.agentServer, workbench.serverOf(current.id))
        }
    }

    // MARK: Body

    var body: some View {
        Group {
            if embedded {
                Group {
                    if let paneSubagent {
                        paneSubagent.page(workbench: workbench)
                            .environment(\.conversationReturnToMain, { self.paneSubagent = nil })
                            .riffetTopBar(material: false) { backBar }
                    } else if let memberRoute {
                        memberPage(memberRoute).riffetTopBar(material: false) { backBar }
                    } else if let destination {
                        destinationPage(destination).riffetTopBar(material: false) { backBar }
                    } else {
                        pane.riffetTopBar(material: false) { paneBar }
                    }
                }
                .riffetTypeBoundary()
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
                    pane
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .principal) { RiffetPaneBarTitle(title: title, scroll: scroll) { mark(folded: true) } }
                            ToolbarItem(placement: .topBarTrailing) { moreMenu }
                        }
                        .navigationDestination(item: $memberRoute, destination: memberPage)
                        .navigationDestination(item: $destination, destination: destinationPage)
                        .navigationDestination(item: $openedSubagent) { target in
                            ConversationSubagentPage(workbench: workbench, sessionID: current.id, projectID: current.projectId,
                                                     toolCallID: target.id, title: target.name, parentItems: nil)
                                .environment(\.conversationReturnToMain, { dismissDetails() })
                        }
                }
            }
        }
        .confirmationDialog(stopping.map { String(localized: "停止「\($0.name)」？", bundle: .riffet) } ?? "",
                            isPresented: Binding(get: { stopping != nil }, set: { if !$0 { stopping = nil } }),
                            titleVisibility: .visible, presenting: stopping) { item in
            Button(String(localized: "停止", bundle: .riffet), role: .destructive) { stop(item) }
        } message: { Text($0.warning ?? "") }
        .confirmationDialog(String(localized: "删除成员「\(member?.name ?? "")」？", bundle: .riffet), isPresented: $deletingMember, titleVisibility: .visible) {
            Button(String(localized: "删除", bundle: .riffet), role: .destructive) {
                guard let member else { return }
                Task { if await workbench.delete(member) { close { navigator.popToRoot() } } }
            }
        } message: { Text(String(localized: "保留历史会话记录，不再出现在团队列表中。", bundle: .riffet)) }
        // Pages pushed in here stand on the sheet's material too (RiffetList).
        .environment(\.riffetPanelSheet, true)
        // Pages opened in here (变更, 文件) raise toasts the conversation's host would show under the sheet.
        .riffetToastHost()
        .sheet(isPresented: $showingContext) { contextSheet.riffetTypeBoundary() }
        .sheet(isPresented: $editingTaskStatus) {
            if let task = linkedTask {
                let owner = workbench.serverOf(current.id)
                TaskStatusSheet(task: task, workbench: workbench, serverID: owner) { nextStatus in
                    Task { await updateTaskStatus(task: task, status: nextStatus) }
                }
                .id([owner, current.id, task.id])
            }
        }
        .sheet(isPresented: $editingMember) {
            if let member {
                NewMemberView(workbench: workbench, member: member) { _ in }
            }
        }
        .sheet(isPresented: $scheduledMessages) {
            if let api = workbench.apiForServer(workbench.serverOf(current.id)) {
                ScheduledMessagesSheet(api: api, sessionID: current.id).id(current.id).riffetTypeBoundary()
            }
        }
        .sheet(isPresented: $sharing) {
            SessionShareSheet(workbench: workbench, sessionID: current.id, sessionTitle: current.title).riffetTypeBoundary()
        }
        .sheet(item: $forkHandoff) { mode in
            ForkHandoffSheet(workbench: workbench, session: current, mode: mode, working: isWorking,
                             onDismiss: { forkHandoff = nil },
                             onLaunched: { launched in
                                 forkHandoff = nil
                                 close { openSession(launched.id) }
                             })
                .riffetTypeBoundary()
        }
        .task(id: marksWatch) {
            let watch = marksWatch
            guard let marks = workbench.marks else { return }
            marks.watch(sessionId: watch.sessionID)
            defer { marks.unwatch(sessionId: watch.sessionID) }
            for await _ in marks.bySession {
                guard !Task.isCancelled else { return }
                let items = marks.marks(sessionId: watch.sessionID)
                if marksSnapshot?.watch != watch || marksSnapshot?.items != items {
                    marksSnapshot = (watch, items)
                }
            }
        }
        .task(id: member?.id) {
            guard let member, assistant == nil else { return }
            ownSetup.memberID = member.id; ownSetup.projectID = member.projectId
            await ownSetup.refresh(workbench.api)
        }
        // The window holds only the newest rows: a child spawned before it is named by the conversation's lanes.
        .task(id: "\(current.id)|\(workbench.history?.hasMore == true)") {
            guard workbench.history?.hasMore == true else { return }
            try? await workbench.store.refreshSubagentLanes()
            lanes = workbench.store.subagentLanes.value
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
    }

    private var pane: some View {
        let current = current
        let subagents = subagents
        let tasks = tasks
        return RiffetPaneList(scroll: scroll, sidebar: embedded) {
            Section { RiffetPaneIdentity(title: title, subtitle: subtitle, scroll: scroll) { mark(folded: false) } }
            // At most one notice, and only for an exception.
            if workbench.control?.blockage == nil, workbench.status?.profilePending?.boolValue == true {
                RiffetNotice.section(.info, String(localized: "新配置将在后端重启后生效", bundle: .riffet))
            } else if current.archivedAt != nil {
                RiffetNotice.section(
                    .info,
                    String(localized: "已归档", bundle: .riffet),
                    actionTitle: workbench.serverReachable ? String(localized: "恢复", bundle: .riffet) : nil,
                    action: workbench.serverReachable ? { Task { await workbench.update(current, archived: false) } } : nil
                )
            }
            Section { RiffetPaneTiles(actions: member == nil ? destinations : memberTiles, sidebar: embedded) }
            if member == nil, let assistant { Section { AssistantSetupRows(workbench: workbench, setup: assistant) } }
            if let member {
                MemberSessionsSection(workbench: workbench, member: member, currentID: current.id, go: { memberRoute = $0 }, open: { id in
                    if id == current.id { dismissDetails() } else { close { navigator.open(id) } }
                })
            }
            if !subagents.isEmpty { work(subagents, title: String(localized: "子 Agent", bundle: .riffet), all: .subagents) }
            if !tasks.isEmpty { work(tasks, title: String(localized: "后台任务", bundle: .riffet), all: .tasks) }
            if !calledSessions.isEmpty { callsSection(calledSessions) }
            outputRows
            markRows
            ConversationRuntimeActionsSection(workbench: workbench, session: current)
            if let member {
                if let task = linkedTask {
                    Section { taskStatusRow(task, last: true) }
                }
                MemberFactRows(workbench: workbench, member: member, setup: memberSetup, permission: permission(current)) { memberRoute = $0 }
                if let context {
                    Section { contextRow(context, first: true, last: true) }
                }
            } else {
                facts(current)
            }
            Section { RiffetPaneFootnote(text: footnote(current)) }
        }
        .accessibilityIdentifier("conversationInformationList")
    }

    /// iPad's column: the folded head and ⋯, over the paper at rest.
    private var paneBar: some View {
        HStack(spacing: 0) {
            RiffetPaneBarTitle(title: title, scroll: scroll) { mark(folded: true) }
            Spacer(minLength: RiffetMetrics.floatingGap)
            moreMenu.frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget)
        }
        .padding(.leading, RiffetMetrics.pageInset).padding(.trailing, RiffetMetrics.floatingGap / 2)
        .frame(minHeight: RiffetMetrics.hitTarget)
    }

    /// A level down in iPad's column: back to the panel. No close: a docked column stays, a floating one closes on its scrim.
    private var backBar: some View {
        HStack(spacing: 0) {
            Button { destination = nil; memberRoute = nil; paneSubagent = nil } label: {
                Image(systemName: "chevron.left").riffetFont(.barTitle)
                    .frame(width: RiffetMetrics.hitTarget, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
            }
            .buttonStyle(RiffetDimPressStyle()).foregroundStyle(palette.fg)
            .accessibilityLabel(String(localized: "返回", bundle: .riffet))
            Spacer(minLength: 0)
        }
        .padding(.horizontal, RiffetMetrics.floatingGap / 2)
        .frame(minHeight: RiffetMetrics.hitTarget)
    }

    // MARK: ⋯

    /// The rarer actions, deleting last behind a divider (mobile.md §1.1「菜单与操作面板」).
    private var moreMenu: some View {
        let current = current
        let pinned = current.pinnedAt != nil, archived = current.archivedAt != nil
        let canResume = resumable
        // mobile.md §2.7: offline, nothing that writes; archived, only 恢复 (how it becomes writable again).
        let online = workbench.serverReachable
        let editable = online && !archived
        return Menu {
            Group {
                Button(String(localized: "定时消息", bundle: .riffet), systemImage: "clock") { scheduledMessages = true }
                    .disabled(!online)
                if let extras = menuExtras, let member {
                    teamRootMenu(extras, member: member)
                } else {
                if let extras = menuExtras {
                    Button(String(localized: "会话目录", bundle: .riffet), systemImage: "list.bullet") { close(extras.openOutline) }
                        .disabled(!extras.hasTurns)
                        .accessibilityIdentifier("conversationOutline")
                }
                if linkedTask != nil, workbench.api != nil {
                    Button(String(localized: "任务状态", bundle: .riffet), systemImage: "checklist") { editingTaskStatus = true }
                        .disabled(!online || taskStatusBusy)
                }
                if !inAssistant {
                    Button(pinned ? String(localized: "取消置顶", bundle: .riffet) : String(localized: "置顶", bundle: .riffet), systemImage: pinned ? "pin.slash" : "pin") {
                        Task { await workbench.update(current, pinned: !pinned) }
                    }
                    .disabled(!editable)
                    Button(String(localized: "重命名", bundle: .riffet), systemImage: "pencil") { close(rename) }
                        .disabled(!editable)
                }
                if menuExtras != nil {
                    optionsMenuItem(current)
                }
                Button(archived ? String(localized: "恢复", bundle: .riffet) : String(localized: "归档", bundle: .riffet),
                       systemImage: archived ? "arrow.uturn.backward" : "archivebox") {
                    Task { await workbench.update(current, archived: !archived) }
                }
                .disabled(!online)
                if canResumeSession {
                    Button(String(localized: "恢复", bundle: .riffet), systemImage: "arrow.clockwise") { close(resumeSession) }
                        .disabled(!online)
                }
                if canResume {
                    Button(String(localized: "在终端恢复", bundle: .riffet), systemImage: "apple.terminal") { close(resumeInTerminal) }
                        .disabled(!online)
                }
                if workbench.api != nil, !inAssistant, !archived {
                    Button(String(localized: "另开会话", bundle: .riffet), systemImage: "arrow.triangle.branch") {
                        forkHandoff = .fork
                    }
                    .disabled(!online)
                    .accessibilityIdentifier("conversationFork")
                    if current.handedOffTo == nil {
                        Button(String(localized: "交接会话", bundle: .riffet), systemImage: "arrow.left.arrow.right") {
                            forkHandoff = .handoff
                        }
                        .disabled(!online)
                        .accessibilityIdentifier("conversationHandoff")
                    }
                    Button(String(localized: "分享会话…", bundle: .riffet), systemImage: "square.and.arrow.up") { sharing = true }
                        .disabled(!online)
                }
                if let extras = menuExtras, extras.resync {
                    ConversationResyncItem(workbench: workbench)
                }
                if let member {
                    let memberPinned = member.pinned?.boolValue == true
                    Button(String(localized: "编辑成员", bundle: .riffet), systemImage: "pencil") { editingMember = true }
                        .disabled(!online)
                    Button(memberPinned ? String(localized: "取消置顶成员", bundle: .riffet) : String(localized: "置顶成员", bundle: .riffet),
                           systemImage: memberPinned ? "pin.slash" : "pin") { Task { await workbench.setPinned(member, !memberPinned) } }
                        .disabled(!online)
                    // A member's tiles are its own; the conversation's destinations are here instead.
                    ForEach(destinations) { item in Button(item.title, systemImage: item.symbol, action: item.action) }
                    Divider()
                    Button(String(localized: "删除成员…", bundle: .riffet), systemImage: "trash", role: .destructive) { deletingMember = true }
                        .disabled(!online)
                } else if workbench.list.canDeleteSessions {
                    Divider()
                    // The server's preview of what goes with it is the confirmation, on the conversation.
                    Button(String(localized: "删除…", bundle: .riffet), systemImage: "trash", role: .destructive) {
                        close { Task { await workbench.requestDeletion(current) } }
                    }
                    .disabled(!online || workbench.deletionLoading != nil)
                }
                }
            }
            .riffetTypeBoundary()
        } label: {
            Image(systemName: "ellipsis").accessibilityLabel(String(localized: "更多", bundle: .riffet))
        }
        .accessibilityIdentifier("conversationDetailsMore")
    }

    /// The conversation can be picked up in a terminal (在终端恢复).
    private var resumable: Bool {
        let current = current
        return current.nativeSessionId != nil && current.terminalHold == nil && current.archivedAt == nil && !quickChat && !inAssistant
    }

    /// A turn in flight: a handoff brief would describe a moving target, so the sheet blocks generation.
    private var isWorking: Bool {
        current.state == .running || current.state == .starting || current.state == .cancelling
    }

    /// The ⋯ of a member's conversation on the 团队 tab's root, whose bar has no ⋯ (`ConversationMenuExtras`): the bar
    /// menu's items within `RiffetMenuLimit.rows`. 查找 · 会话目录 · 终端 are one row of icons, then the code places and
    /// 归档; the rarer ones go under 更多; the two deletions come last.
    @ViewBuilder private func teamRootMenu(_ extras: ConversationMenuExtras, member: AgentMember) -> some View {
        let current = current
        let pinned = current.pinnedAt != nil, archived = current.archivedAt != nil
        let online = workbench.serverReachable
        let editable = online && !archived
        let memberPinned = member.pinned?.boolValue == true
        ControlGroup {
            ForEach(destinations.filter { $0.symbol == "magnifyingglass" }) { item in Button(item.title, systemImage: item.symbol, action: item.action) }
            Button(String(localized: "会话目录", bundle: .riffet), systemImage: "list.bullet") { close(extras.openOutline) }
                .disabled(!extras.hasTurns)
                .accessibilityIdentifier("conversationOutline")
            ForEach(destinations.filter { $0.symbol == "terminal" }) { item in Button(item.title, systemImage: item.symbol, action: item.action) }
        }
        ForEach(destinations.filter { $0.symbol != "magnifyingglass" && $0.symbol != "terminal" }) { item in
            Button(item.title, systemImage: item.symbol, action: item.action)
        }
        Button(archived ? String(localized: "恢复", bundle: .riffet) : String(localized: "归档", bundle: .riffet),
               systemImage: archived ? "arrow.uturn.backward" : "archivebox") {
            Task { await workbench.update(current, archived: !archived) }
        }
        .disabled(!online)
        Menu(String(localized: "更多", bundle: .riffet), systemImage: "ellipsis.circle") {
            if linkedTask != nil, workbench.api != nil {
                Button(String(localized: "任务状态", bundle: .riffet), systemImage: "checklist") { editingTaskStatus = true }
                    .disabled(!online || taskStatusBusy)
            }
            if !inAssistant {
                Button(pinned ? String(localized: "取消置顶", bundle: .riffet) : String(localized: "置顶", bundle: .riffet), systemImage: pinned ? "pin.slash" : "pin") {
                    Task { await workbench.update(current, pinned: !pinned) }
                }
                .disabled(!editable)
                Button(String(localized: "重命名", bundle: .riffet), systemImage: "pencil") { close(rename) }
                    .disabled(!editable)
            }
            optionsMenuItem(current)
            if canResumeSession {
                Button(String(localized: "恢复", bundle: .riffet), systemImage: "arrow.clockwise") { close(resumeSession) }
                    .disabled(!online)
            }
            if resumable {
                Button(String(localized: "在终端恢复", bundle: .riffet), systemImage: "apple.terminal") { close(resumeInTerminal) }
                    .disabled(!online)
            }
            Button(String(localized: "编辑成员", bundle: .riffet), systemImage: "pencil") { editingMember = true }
                .disabled(!online)
            Button(memberPinned ? String(localized: "取消置顶成员", bundle: .riffet) : String(localized: "置顶成员", bundle: .riffet),
                   systemImage: memberPinned ? "pin.slash" : "pin") { Task { await workbench.setPinned(member, !memberPinned) } }
                .disabled(!online)
            ConversationPluginItems(workbench: workbench, sessionID: current.id, blocked: extras.blocked)
            if extras.resync { ConversationResyncItem(workbench: workbench) }
        }
        Divider()
        if workbench.list.canDeleteSessions {
            // The server's preview of what goes with it is the confirmation, on the conversation.
            Button(String(localized: "删除…", bundle: .riffet), systemImage: "trash", role: .destructive) {
                close { Task { await workbench.requestDeletion(current) } }
            }
            .disabled(!online || workbench.deletionLoading != nil)
        }
        Button(String(localized: "删除成员…", bundle: .riffet), systemImage: "trash", role: .destructive) { deletingMember = true }
            .disabled(!online)
    }

    // MARK: Destinations

    private var destinations: [RiffetPaneAction] {
        var result: [RiffetPaneAction] = []
        if !quickChat, project != nil, !inAssistant {
            result.append(.init(symbol: "point.3.connected.trianglepath.dotted", title: String(localized: "变更", bundle: .riffet)) { destination = .changes })
            result.append(.init(symbol: "folder", title: String(localized: "文件", bundle: .riffet)) { destination = .files })
        }
        if supportsTerminal, !quickChat { result.append(.init(symbol: "terminal", title: String(localized: "终端", bundle: .riffet)) { close(openTerminal) }) }
        result.append(.init(symbol: "magnifyingglass", title: String(localized: "查找", bundle: .riffet)) { close(find) })
        return result
    }

    private var memberTiles: [RiffetPaneAction] { memberPaneTiles(memberSetup) { memberRoute = $0 } }

    @ViewBuilder private func memberPage(_ route: MemberRoute) -> some View {
        if let member {
            MemberRouteDestination(workbench: workbench, member: member, setup: memberSetup, route: route, currentID: current.id,
                                   open: { id in if id == current.id { dismissDetails() } else { close { navigator.open(id) } } })
        }
    }

    @ViewBuilder private func optionsMenuItem(_ current: Session) -> some View {
        if embedded {
            Button(String(localized: "会话选项", bundle: .riffet), systemImage: "slider.horizontal.3") { destination = .options }
        } else {
            ConversationOptionsLink(workbench: workbench, session: current)
        }
    }

    @ViewBuilder private func destinationPage(_ target: Destination) -> some View {
        switch target {
        case .files: if let project { ProjectFilesView(workbench: workbench, project: project) }
        case .file(let path): ConversationFilePage(workbench: workbench, projectID: current.projectId, path: path)
        case .output(let path): SessionOutputDiffPage(workbench: workbench, session: session, path: path, project: project)
        case .changes: if let project { ProjectChangesView(workbench: workbench, project: project) }
        case .options: SessionOptionsView(workbench: workbench, session: current)
        case .subagents: allItems(subagents, title: String(localized: "子 Agent", bundle: .riffet))
        case .tasks: allItems(tasks, title: String(localized: "后台任务", bundle: .riffet))
        case .calls: allCalls(calledSessions)
        }
    }

    @ViewBuilder private func subagentPage(_ item: Item, goBack: @escaping () -> Void) -> some View {
        if let entry = item.subagent {
            ConversationSubagentPage(workbench: workbench, sessionID: current.id, projectID: current.projectId,
                                     toolCallID: entry.toolCallId, title: entry.name, parentItems: nil)
                .environment(\.conversationReturnToMain, goBack)
        }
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

    // MARK: Work rows

    /// The first three under their title with 「N 个运行中 · 共 M」, then 「全部 N 个」 one level down.
    @ViewBuilder private func work(_ items: [Item], title: String, all: Destination) -> some View {
        let running = items.count(where: \.running)
        Section {
            ForEach(items.prefix(3)) { item in
                row(item, first: item.id == items.first?.id, last: items.count <= 3 && item.id == items.last?.id, full: false)
            }
            if items.count > 3 {
                RiffetPaneMoreRow(title: String(localized: "全部 \(items.count) 个", bundle: .riffet)) { destination = all }
            }
        } header: {
            RiffetSectionTitle(title, figure: running > 0 ? String(localized: "\(Int32(running)) 个运行中 · 共 \(Int32(items.count))", bundle: .riffet) : "\(items.count)")
        }
        .accessibilityIdentifier("conversationSubagents")
    }

    /// One subagent or task: its state first, the name on up to two lines, its time at the end. A running one stops on a long
    /// press (and a swipe in the full list, where its second line says what it is).
    @ViewBuilder private func row(_ item: Item, first: Bool, last: Bool, full: Bool) -> some View {
        let label = itemLabel(item, full: full)
        Group {
            if let entry = item.subagent {
                Button { open(entry, item) } label: { label }.riffetGroupedPress(first: first, last: last)
            } else {
                label.frame(maxWidth: .infinity, minHeight: RiffetMetrics.settingsRowHeight, alignment: .leading)
                    .listRowInsets(EdgeInsets(top: 0, leading: RiffetMetrics.groupInset, bottom: 0, trailing: RiffetMetrics.groupInset))
            }
        }
        .contextMenu { if item.canStop { Button(String(localized: "停止", bundle: .riffet), systemImage: "stop.circle", role: .destructive) { stopping = item } } }
        .swipeActions(edge: .trailing) { if full && item.canStop { Button(String(localized: "停止", bundle: .riffet)) { stopping = item }.tint(palette.danger) } }
        .accessibilityAction(named: String(localized: "停止", bundle: .riffet)) { if item.canStop { stopping = item } }
    }

    /// Only a running task's time moves, once a second; everything else is drawn once.
    @ViewBuilder private func itemLabel(_ item: Item, full: Bool) -> some View {
        if item.running && item.task != nil {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                RiffetPaneItemLabel(status: item.status, title: item.name, subtitle: full ? item.detail : nil, value: elapsed(item, at: context.date))
            }
        } else {
            RiffetPaneItemLabel(status: item.status, title: item.name, subtitle: full ? item.detail : nil, value: elapsed(item, at: Date()))
        }
    }

    /// A subagent's transcript: beside the conversation on a docked iPad column, over it otherwise.
    private func open(_ entry: SubagentEntry, _ item: Item) {
        guard embedded else { openedSubagent = SubagentTarget(id: entry.toolCallId, name: entry.name); return }
        if docked {
            paneSubagent = ConversationSubagentRoute(sessionID: current.id, projectID: current.projectId, toolCallID: entry.toolCallId, title: entry.name)
        } else { fullScreenSubagent = item }
    }

    /// How long it has run, while it runs; how long it took once over.
    private func elapsed(_ item: Item, at date: Date) -> String? {
        guard let task = item.task,
              let millis = ActivityPresentationKt.activityElapsedMs(activity: task, nowMillis: Int64(date.timeIntervalSince1970 * 1000)) else { return nil }
        return ActivityPresentationKt.activityDuration(millis: millis.int64Value)
    }

    private func allItems(_ items: [Item], title: String) -> some View {
        RiffetList {
            Section {
                ForEach(items) { item in row(item, first: item.id == items.first?.id, last: item.id == items.last?.id, full: true) }
            }
        }
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
    }

    private func stop(_ item: Item) {
        guard let task = item.task else { return }
        Task { await workbench.stop(activity: task.id) }
    }

    // MARK: Agent calls

    private var callUnavailableReason: String? {
        if workbench.api == nil { return String(localized: "未连接服务器", bundle: .riffet) }
        if !workbench.serverReachable || workbench.list.unreachable || workbench.serverBadge(for: current.id)?.offline == true {
            return String(localized: "离线", bundle: .riffet)
        }
        return nil
    }

    @ViewBuilder private func callsSection(_ calls: [Session]) -> some View {
        let running = calls.count(where: { $0.state.isActive })
        let unavailable = callUnavailableReason
        let figure = unavailable ?? (running > 0
            ? String(localized: "\(Int32(running)) 个运行中 · 共 \(Int32(calls.count))", bundle: .riffet)
            : "\(calls.count)")
        Section {
            ForEach(calls.prefix(3), id: \.id) { call in
                calledSessionRow(
                    call,
                    disabled: unavailable != nil,
                    first: call.id == calls.first?.id,
                    last: calls.count <= 3 && call.id == calls.last?.id
                )
            }
            if calls.count > 3 {
                RiffetPaneMoreRow(title: String(localized: "全部 \(calls.count) 个", bundle: .riffet)) { destination = .calls }
            }
        } header: {
            RiffetSectionTitle(String(localized: "调用", bundle: .riffet), figure: figure)
        }
    }

    private func allCalls(_ calls: [Session]) -> some View {
        let disabled = callUnavailableReason != nil
        return RiffetList {
            Section {
                ForEach(calls, id: \.id) { call in
                    calledSessionRow(call, disabled: disabled, first: call.id == calls.first?.id, last: call.id == calls.last?.id)
                }
            }
        }
        .navigationTitle(String(localized: "调用", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func calledSessionRow(_ call: Session, disabled: Bool, first: Bool, last: Bool) -> some View {
        let serverID = workbench.serverOf(call.id)
        let rowDisabled = disabled || workbench.serverBadge(for: call.id)?.offline == true
        let localMember = serverID.isEmpty ? call.agentMemberId.flatMap { workbench.member($0) } : nil
        let targetName = localMember?.name ?? workbench.agentLabel(call.agentID, serverID: serverID)
        let title = call.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : call.shownTitle
        let trailing: (text: String, color: Color)? = rowDisabled ? nil : {
            if call.state == .waiting { return (String(localized: "等待你", bundle: .riffet), palette.warning) }
            if call.state.isActive { return (String(localized: "运行中", bundle: .riffet), palette.fg3) }
            if call.state == .failed { return (String(localized: "失败", bundle: .riffet), palette.danger) }
            return nil
        }()
        return RiffetPaneRow(
            title: title,
            titleLines: 2,
            subtitle: targetName,
            value: trailing?.text,
            valueColor: trailing?.color,
            first: first,
            last: last,
            enabled: !rowDisabled,
            dimWhenDisabled: true,
            action: { close { openSession(call.id) } }
        ) {
            calledSessionMark(call, member: localMember, serverID: serverID)
        }
    }

    @ViewBuilder private func calledSessionMark(_ call: Session, member: AgentMember?, serverID: String) -> some View {
        if call.state == .waiting {
            RiffetStatusDot(state: .waiting, size: RiffetMetrics.floatingGap)
        } else if call.state.isActive {
            RunningArc(color: palette.accent).frame(width: RiffetMetrics.groupGap, height: RiffetMetrics.groupGap)
        } else if call.state == .failed {
            Image(systemName: "exclamationmark.circle.fill").riffetFont(.label).foregroundStyle(palette.danger)
        } else if let member {
            MemberAvatarView(workbench: workbench, member: member, size: RiffetSidePanes.barMark)
        } else {
            AgentGlyph(agent: call.agentID, size: 18, color: palette.fg2)
                .environment(\.agentServer, serverID)
        }
    }

    private func updateTaskStatus(task: WorkItemSummary, status: String) async {
        guard !taskStatusBusy, task.status != status else { return }
        taskStatusBusy = true
        defer { taskStatusBusy = false }
        do {
            _ = try await workbench.updateWorkItemStatus(id: task.id, status: status)
        } catch {
            RiffetToastCenter.shared.error(error.riffetMessage)
        }
    }

    // MARK: Outputs and marks

    @ViewBuilder private var outputRows: some View {
        if !quickChat, !inAssistant, workbench.selected?.id == session.id,
           let outputs = workbench.outputs, !outputs.items.isEmpty {
            let preview = outputs.items.prefix(5)
            let hasMore = outputs.total > 5
            Section {
                ForEach(preview, id: \.path) { file in
                    let path = file.path as NSString
                    let hasDiff = file.added > 0 || file.removed > 0
                    RiffetPaneRow(
                        title: path.lastPathComponent,
                        subtitle: path.deletingLastPathComponent.nilIfEmpty,
                        subtitleTruncation: .head,
                        value: hasDiff ? nil : file.status?.nilIfEmpty,
                        first: file.path == preview.first?.path,
                        last: !hasMore && file.path == preview.last?.path,
                        action: {
                            destination = file.hasSnapshotDiff?.boolValue == true ? .output(file.path)
                                : project != nil && (file.status == "deleted" || file.outsideProject?.boolValue == true)
                                    ? .changes : .file(file.path)
                        }
                    ) {
                        RiffetPaneIcon(symbol: "doc.text")
                    } trailing: {
                        if hasDiff {
                            HStack(spacing: RiffetMetrics.floatingGap / 2) {
                                if file.added > 0 { Text(verbatim: "+\(file.added)").riffetFont(.monoMeta).foregroundStyle(palette.success) }
                                if file.removed > 0 { Text(verbatim: "−\(file.removed)").riffetFont(.monoMeta).foregroundStyle(palette.danger) }
                            }
                            .fixedSize()
                        }
                    }
                }
                if hasMore {
                    RiffetPaneMoreRow(title: String(localized: "查看全部 \(outputs.total) 个", bundle: .riffet)) { destination = .changes }
                }
            } header: {
                RiffetSectionTitle(String(localized: "产出", bundle: .riffet), figure: "\(outputs.total)")
            }
        }
    }

    @ViewBuilder private var markRows: some View {
        if let marksSnapshot, marksSnapshot.watch == marksWatch, !marksSnapshot.items.isEmpty {
            let preview = marksSnapshot.items.prefix(5)
            Section {
                ForEach(preview, id: \.id) { mark in
                    let snippet = mark.snapshot.text.split(whereSeparator: \.isNewline)
                        .lazy.map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
                    RiffetPaneRow(
                        title: snippet ?? mark.snapshot.sessionTitle,
                        subtitle: mark.note?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty,
                        subtitleLines: 2,
                        first: mark.id == preview.first?.id,
                        last: mark.id == preview.last?.id,
                        action: {
                            UIPasteboard.general.string = mark.snapshot.text
                            RiffetToastCenter.shared.show(String(localized: "已复制", bundle: .riffet), kind: .success)
                        }
                    ) {
                        RiffetPaneIcon(symbol: "bookmark")
                    }
                }
            } header: {
                RiffetSectionTitle(String(localized: "收藏", bundle: .riffet), figure: "\(marksSnapshot.items.count)")
            }
        }
    }

    // MARK: Facts

    private func permission(_ current: Session) -> String? {
        guard !quickChat, let approval = NativeConfigurationSummary.approval(status: workbench.status, agent: current.agentID, sessionApproval: current.approval) else { return nil }
        return NativeConfigurationSummary.permissionTitle(approval, agent: current.agentID,
                                                          label: catalog?.capabilities.permissions.first { $0.id == approval }?.label)
    }

    /// Every fact row shares one `RiffetPaneRow` 22pt leading icon column and 16pt inset (`mobile.md §2.7`).
    @ViewBuilder private func facts(_ current: Session) -> some View {
        let task = linkedTask
        let workspace = quickChat || inAssistant ? nil : project
        let permission = permission(current)
        let tags = inAssistant ? [] : current.tags
        let context = context
        if task != nil || workspace != nil || permission != nil || !tags.isEmpty || context != nil {
            Section {
                if let task {
                    taskStatusRow(task, last: workspace == nil && context == nil && permission == nil && tags.isEmpty)
                }
                if let workspace {
                    let branch = workspace.worktree.map { $0.branch.hasPrefix("refs/heads/") ? String($0.branch.dropFirst("refs/heads/".count)) : $0.branch }
                    RiffetPaneRow(
                        title: workspace.worktree == nil ? workspace.name : String(localized: "\(workspace.name)（Worktree）", bundle: .riffet),
                        subtitle: [branch, tildePath(workspace.cwd)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "),
                        subtitleTruncation: .head
                    ) {
                        RiffetPaneIcon(symbol: "folder")
                    }
                    .accessibilityIdentifier("sessionInformationDirectory")
                    .contextMenu {
                        Button(String(localized: "复制", bundle: .riffet), systemImage: "doc.on.doc") { UIPasteboard.general.string = workspace.cwd }
                    }
                }
                if let context {
                    contextRow(context, first: task == nil && workspace == nil, last: permission == nil && tags.isEmpty)
                }
                if let permission {
                    RiffetPaneRow(title: String(localized: "权限模式", bundle: .riffet), value: permission) {
                        RiffetPaneIcon(symbol: "checkmark.shield")
                    }
                    .contextMenu {
                        Button(String(localized: "复制", bundle: .riffet), systemImage: "doc.on.doc") { UIPasteboard.general.string = permission }
                    }
                }
                if !tags.isEmpty {
                    let tagText = tags.map { "#" + $0 }.joined(separator: " ")
                    RiffetPaneRow(title: String(localized: "标签", bundle: .riffet), value: tagText) {
                        RiffetPaneIcon(symbol: "tag")
                    }
                    .contextMenu {
                        Button(String(localized: "复制", bundle: .riffet), systemImage: "doc.on.doc") { UIPasteboard.general.string = tagText }
                    }
                }
            } header: { RiffetSectionTitle(String(localized: "详情", bundle: .riffet)) }
        }
    }

    private func taskStatusRow(_ task: WorkItemSummary, last: Bool) -> some View {
        let canEdit = workbench.api != nil && workbench.serverReachable && !taskStatusBusy
        return RiffetPaneRow(
            title: "#\(task.number)",
            value: taskStatusBusy ? nil : TaskStatusIcon.label(task.status),
            valueColor: task.status == "review" ? palette.warning : palette.fg3,
            chevron: !taskStatusBusy && canEdit,
            first: true,
            last: last,
            enabled: canEdit,
            action: { editingTaskStatus = true }
        ) {
            TaskStatusIcon(status: task.status, background: palette.paneCard)
                .frame(width: 16, height: 16)
        } trailing: {
            if taskStatusBusy {
                TurningArc(color: palette.fg3).frame(width: RiffetMetrics.groupGap, height: RiffetMetrics.groupGap)
            }
        }
        .accessibilityLabel(String(localized: "任务状态", bundle: .riffet))
        .accessibilityValue("#\(task.number)，\(TaskStatusIcon.label(task.status))")
    }

    private func contextRow(_ usage: NativeContext, first: Bool, last: Bool) -> some View {
        let ratio = usage.size > 0 ? Double(usage.used) / Double(usage.size) : 0
        return RiffetPaneRow(
            title: String(localized: "上下文", bundle: .riffet),
            value: ratio.formatted(.percent.precision(.fractionLength(0))),
            chevron: true,
            first: first,
            last: last,
            action: { showingContext = true }
        ) {
            RiffetContextRing(ratio: ratio)
        }
    }

    private var compressionCommand: String? {
        compactPrompt(capabilities: catalog?.capabilities, catalog: slashCatalog)
    }

    private var canCompact: Bool {
        compressionCommand != nil &&
        current.archivedAt == nil && current.terminalHold == nil
            && workbench.selected?.id == session.id && workbench.connection is RiffetConnectionStateLive
    }

    private var contextSheet: some View {
        NavigationStack {
            RiffetList {
                if let context {
                    Section {
                        RiffetValueRow(label: String(localized: "已使用", bundle: .riffet), value: context.used.formatted() + " tokens")
                        RiffetValueRow(label: context.limitKind == "compaction"
                                       ? String(localized: "自动压缩阈值", bundle: .riffet)
                                       : String(localized: "上下文窗口", bundle: .riffet), value: context.size.formatted() + " tokens")
                    }
                    if !context.breakdown.isEmpty {
                        Section {
                            ForEach(context.breakdown, id: \.id) { part in
                                RiffetValueRow(label: part.label.isEmpty ? part.id : part.label,
                                               value: (context.breakdownEstimated ? "~" : "") + part.tokens.formatted())
                            }
                        } header: { RiffetSectionTitle(String(localized: "用量分解", bundle: .riffet)) }
                    }
                    if canCompact {
                        Section {
                            Button { Task { await compactContext() } } label: {
                                Text("压缩上下文", bundle: .riffet).riffetFont(.body).foregroundStyle(palette.accent)
                            }
                            .riffetGroupedPress(first: true, last: true)
                            .disabled(compacting)
                        }
                    }
                }
            }
            .navigationTitle(String(localized: "上下文", bundle: .riffet))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(String(localized: "完成", bundle: .riffet)) { showingContext = false }
                }
            }
        }
        .riffetToastHost()
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
    }

    private func compactContext() async {
        guard canCompact, let compressionCommand, !compacting, workbench.store.openSession.value.sessionId == session.id else { return }
        compacting = true
        defer { compacting = false }
        do {
            if try await workbench.store.enqueueCompaction(session: current, command: compressionCommand).boolValue {
                showingContext = false
            }
        } catch {
            RiffetToastCenter.shared.error(error.riffetMessage)
        }
    }

    /// 「4 小时前创建 · 5 分钟前活动」.
    private func footnote(_ current: Session) -> String {
        let now = Date.now
        let created = ServerTime.date(current.createdAt).map { relativeTimeAgo($0, now: now) }
        let active = ServerTime.date(SidebarModelKt.activityAt(session: current)).map { relativeTimeAgo($0, now: now) }
        guard let created else { return "" }
        guard let active else { return String(localized: "\(created)创建", bundle: .riffet) }
        return String(localized: "\(created)创建 · \(active)活动", bundle: .riffet)
    }

    /// The path with the home directory written `~`.
    private func tildePath(_ path: String) -> String {
        path.replacingOccurrences(of: #"^(/Users/[^/]+|(/[^/]+)?/home/[^/]+|/root)(?=/|$)"#, with: "~", options: .regularExpression)
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
