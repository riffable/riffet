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
                if let server = workbench.serverBadge(for: session.id) {
                    Text(server.label).riffetFont(.caption).foregroundStyle(palette.fg3)
                        .fixedSize(horizontal: false, vertical: true)
                }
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
