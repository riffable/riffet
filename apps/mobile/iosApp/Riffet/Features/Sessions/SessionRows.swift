import SwiftUI
import RiffetKit

// The session list's rows (mobile.md §2.1, ios.md §2.2): project headings, session rows with their swipe actions,
// context menu and preview, and the list's item and order types.

/// Project group header row: collapses to one line with its count, remembers the choice,
/// supports pinning non-system projects, and shows an unread marker while collapsed
/// (`waiting`/`running` sessions are already lifted into their own top sections).
struct ProjectHeaderRow: View {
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
struct SessionRow: View {
    let session: Session
    let workbench: Workbench
    let projectIndex: SessionProjectIndex
    let openSessionID: String?
    let showsProject: Bool
    let actions: SessionRowActions
    var sidebar = false

    var body: some View {
        Button { actions.open(.session(session.id, session.state == .waiting)) } label: {
            SessionRowLabel(session: session, workbench: workbench, projectIndex: projectIndex, openSessionID: openSessionID,
                            showsProject: showsProject, sidebar: sidebar)
        }
        .buttonStyle(RiffetRowPressStyle(radius: RiffetMetrics.controlRadius))
        .contentShape(.hoverEffect, RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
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

struct SessionRowSwipe: View {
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

struct SessionRowMenu: View {
    let session: Session
    let workbench: Workbench
    let actions: SessionRowActions
    var body: some View {
        let task = session.workItemId.flatMap { workbench.homeListPresentation.workItemOf(workItemId: $0) }
        Section {
            if let task, workbench.api != nil {
                Menu {
                    Section {
                        ForEach(TaskStatusIcon.primaryStatuses, id: \.self) { status in statusButton(task: task, status: status) }
                    }
                    Section {
                        ForEach(TaskStatusIcon.secondaryStatuses, id: \.self) { status in statusButton(task: task, status: status) }
                    }
                } label: {
                    Label(String(localized: "任务状态", bundle: .riffet), systemImage: "checklist")
                }
            }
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

    private func statusButton(task: WorkItemSummary, status: String) -> some View {
        Button {
            guard task.status != status else { return }
            Task {
                do { _ = try await workbench.updateWorkItemStatus(id: task.id, status: status) }
                catch { RiffetToastCenter.shared.error(error.riffetMessage) }
            }
        } label: {
            if task.status == status {
                Label(TaskStatusIcon.label(status), systemImage: "checkmark")
            } else {
                Text(TaskStatusIcon.label(status))
            }
        }
    }
}

/// What a long press lifts above the menu: which conversation it is, with all of its title (mobile.md §1.1).
struct SessionRowPreview: View {
    let session: Session
    let workbench: Workbench
    @Environment(\.palette) private var palette

    var body: some View {
        let name = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        let snapshot = workbench.homeListPresentation
        HStack(alignment: .top, spacing: RiffetMetrics.groupGap) {
            SessionMark(agent: session.agentID, taskStatus: session.workItemId.flatMap { snapshot.workItemOf(workItemId: $0) }?.status,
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
        let project = workbench.homeListPresentation.projectNameOf(projectId: session.projectId)
        let ago = ServerTime.date(SidebarModelKt.activityAt(session: session))
            .map { $0.formatted(.relative(presentation: .named, unitsStyle: .wide).locale(AppLocalization.shared.locale)) }
        return [workbench.agentLabel(session.agentID, serverID: workbench.serverOf(session.id)), project, ago].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// What a row does, handed to every row as one object: closures as row properties would be new on
/// each pass, so every row on screen would count as changed (ios-performance.md §2.3).
final class SessionRowActions {
    var open: (MobileRoute) -> Void = { _ in }
    var rename: (Session) -> Void = { _ in }
    var tag: (Session) -> Void = { _ in }
    var toggleProject: (String) -> Void = { _ in }
    var toggleProjectPin: (Project) -> Void = { _ in }
}

/// What a task-list row shows. Its body runs only for rows on screen.
struct SessionRowLabel: View {
    let session: Session
    let workbench: Workbench
    let projectIndex: SessionProjectIndex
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
                        .riffetFont(.rowTitle, weight: !sidebar && unseen ? .medium : nil)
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
        .background(open ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: RiffetMetrics.controlRadius, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([name, status(now: now)?.word ?? session.state.label, time].filter { !$0.isEmpty }.joined(separator: "，"))
    }

    /// The task this conversation works on (`Session.workItemId`): its status rides on the mark.
    private var task: WorkItemSummary? {
        guard let id = session.workItemId else { return nil }
        return workbench.homeListPresentation.workItemOf(workItemId: id)
    }

    /// After the status word: why it failed, else where it runs, or under a project's own heading the Agent.
    func detail(_ session: Session) -> String {
        if failedUnseen(session), let reason = session.error?.split(whereSeparator: \.isNewline).first.map(String.init), !reason.isEmpty { return reason }
        if showsProject { return displayProjectName(for: session.projectId) ?? String(localized: "项目", bundle: .riffet) }
        return workbench.agentLabel(session.agentID)
    }
    /// Kotlin's name index holds each checkout's own name; the row displays its origin's name.
    private func displayProjectName(for projectID: String) -> String? {
        let snapshot = workbench.homeListPresentation
        let origin = projectIndex.resolved(in: snapshot.list, showArchived: true)[projectID]
        return snapshot.projectNameOf(projectId: origin?.id ?? projectID) ?? origin?.name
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
        .riffetFont(.rowDetail).foregroundStyle(palette.fg3).lineLimit(1)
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

/// A heading, a conversation, a plugin approval, or a hit in the local message index.
enum HomeListItem: Identifiable {
    case header(String, String, count: Int, first: Bool)
    case project(Project, count: Int, collapsed: Bool, unreadCount: Int, first: Bool)
    /// `underProject`: under a project's own heading, where the row names its Agent instead of the project.
    case session(Session, underProject: Bool)
    case approval(ServerApproval)
    case message(IndexHit)
    var id: String {
        switch self {
        case let .header(key, _, _, _): "header." + key
        case let .project(project, _, _, _, _): "project." + project.id
        case let .session(session, _): session.id
        case let .approval(entry): "approval." + entry.serverId + "|" + entry.approval.key
        case let .message(hit): "message.\(hit.sessionId)|\(hit.sequence)"
        }
    }
}

struct HomeMessageHitLabel: View {
    let title: String
    let hit: IndexHit
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var snippet: AttributedString {
        var text = AttributedString(hit.snippet)
        for match in hit.highlights {
            let start = Int(match.first), length = Int(match.last) - start + 1
            guard start >= 0, length > 0,
                  let range = Range(NSRange(location: start, length: length), in: hit.snippet),
                  let slice = Range(range, in: text) else { continue }
            text[slice].foregroundColor = palette.accent
        }
        return text
    }

    var body: some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            Image(systemName: "text.magnifyingglass")
                .riffetFont(.label).foregroundStyle(palette.fg3)
                .frame(width: SessionMark.size)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: RiffetMetrics.floatingGap / 2) {
                HStack(alignment: .firstTextBaseline, spacing: RiffetMetrics.floatingGap) {
                    Text(title).riffetFont(.rowTitle).foregroundStyle(palette.fg)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    Text(sessionRowTime(hit.createdAt)).riffetFont(.caption).foregroundStyle(palette.fg3)
                        .monospacedDigit().fixedSize()
                }
                Text(snippet).riffetFont(.rowDetail).foregroundStyle(palette.fg3).lineLimit(2)
            }
        }
        .padding(.horizontal, RiffetMetrics.pageInset)
        .padding(.vertical, RiffetMetrics.floatingGap)
        .frame(minHeight: RiffetMetrics.sessionRowHeight)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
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

/// Each page retains the group owners for its current list. Archived owners are also needed for row names.
@MainActor final class SessionProjectIndex {
    private var source: HeldIdentity?
    private var live: [String: Project]?
    private var all: [String: Project]?

    func resolved(in list: SessionListState, showArchived: Bool) -> [String: Project] {
        let identity = HeldIdentity(list)
        if source != identity {
            source = identity
            live = nil
            all = nil
        }
        if let cached = showArchived ? all : live { return cached }
        let projects = list.projects
        let byID = Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var resolved: [String: Project] = [:]
        resolved.reserveCapacity(projects.count)
        for project in projects {
            var current = project
            var visited: Set<String> = [project.id]
            // Archiving any node hides its descendants from the live project groups.
            while showArchived || current.archivedAt == nil {
                guard let originID = current.worktree?.originProjectId, let origin = byID[originID] else {
                    resolved[project.id] = current
                    break
                }
                guard visited.insert(originID).inserted else {
                    resolved[project.id] = project
                    break
                }
                current = origin
            }
        }
        if showArchived { all = resolved } else { live = resolved }
        return resolved
    }
}

extension SessionListPresentation {
    /// For an entry-server project in the projection, the live card has every running session in its group.
    @MainActor func runningCount(projectID: String, serverID: String, projects: SessionProjectIndex) async -> Int {
        let list = self.list
        if serverID.isEmpty, !locale.isEmpty, list.serverOf(objectId: projectID).isEmpty {
            let owners = projects.resolved(in: list, showArchived: false)
            if owners[projectID]?.id == projectID {
                return defaultProjectContent.live.count {
                    owners[$0.projectId]?.id == projectID && SidebarModelKt.isRunningSession(session: $0)
                }
            }
        }
        return await Task.detached(priority: .userInitiated) {
            SidebarModelKt.visibleGroups(projects: list.projects, sessions: list.sessions, query: "", showArchived: false)
                .first { $0.project.id == projectID }?.sessions.count { SidebarModelKt.isRunningSession(session: $0) } ?? 0
        }.value
    }
}

/// An object as a key (`.task(id:)`, a cache's key): held, so a later object can never take a freed one's address
/// and be mistaken for it, as an `ObjectIdentifier` alone can.
struct HeldIdentity: Hashable {
    let object: AnyObject
    init(_ object: AnyObject) { self.object = object }
    static func == (lhs: HeldIdentity, rhs: HeldIdentity) -> Bool { lhs.object === rhs.object }
    func hash(into hasher: inout Hasher) { hasher.combine(ObjectIdentifier(object)) }
}
