import SwiftUI
import RiffetKit

// A member's panel (mobile.md §2.7, §9.12): its head, 记忆 · 规则 · 能力 · 文件, its conversations, the facts, and the
// small actions. The conversation's details and the fresh member's page both put these sections in their list.

/// Where a row of the panel leads.
enum MemberRoute: Hashable {
    case page(AssistantPage), files, sessions, delegations
}

/// The destination pages of a `MemberRoute`; the host attaches it with `navigationDestination(item:)`.
struct MemberRouteDestination: View {
    let workbench: Workbench
    let member: AgentMember
    let setup: AssistantSetup
    let route: MemberRoute
    let currentID: String?
    let open: (String) -> Void

    var body: some View {
        switch route {
        case let .page(page): page.destination(workbench: workbench, setup: setup)
        case .files: MemberFilesView(workbench: workbench, member: member, setup: setup)
        case .sessions: MemberSessionsPage(workbench: workbench, member: member, currentID: currentID, open: open)
        case .delegations: AssistantDelegationsView(workbench: workbench, setup: setup)
        }
    }
}

/// Who started a conversation of a member: you, the schedule, or another member that called it.
@MainActor struct MemberInitiator {
    enum Kind { case owner, automatic, member(AgentMember) }
    let kind: Kind

    init(session: Session, workbench: Workbench) {
        switch session.origin?.kind {
        case "call":
            if let members = workbench.teamMembers,
               let caller = callerMember(session: session, sessions: workbench.list.sessions, projects: workbench.list.projects, members: members) { kind = .member(caller) }
            else { kind = .automatic }
        case "automation", "schedule", "template", "assistant": kind = .automatic
        default: kind = .owner
        }
    }

    var name: String {
        switch kind {
        case .owner: String(localized: "你", bundle: .riffet)
        case .automatic: String(localized: "自动", bundle: .riffet)
        case let .member(member): String(localized: "\(member.name) 调用", bundle: .riffet)
        }
    }
}

/// The initiator's small avatar: the owner, the calling member, or a neutral disc for the schedule.
struct InitiatorAvatar: View {
    let workbench: Workbench
    let initiator: MemberInitiator
    let size: CGFloat
    @Environment(\.palette) private var palette
    var body: some View {
        switch initiator.kind {
        case .owner: OwnerAvatarView(workbench: workbench, owner: workbench.owner, size: size)
        case let .member(member): MemberAvatarView(workbench: workbench, member: member, size: size)
        case .automatic:
            Image(systemName: "clock").font(.system(size: size * 0.5)).foregroundStyle(palette.fg2)
                .frame(width: size, height: size).background(Circle().fill(palette.bgActive)).accessibilityHidden(true)
        }
    }
}

/// The conversation's own mark: waiting, running or unread.
func memberSessionMark(_ session: Session) -> MemberRowMark {
    if session.state == .waiting { return .waiting }
    if session.state.isActive { return .running }
    return SidebarModelKt.isDoneUnseen(session: session) ? .unread : .none
}

// MARK: - Sections

/// 记忆 · 规则 · 能力, and 文件 once the member has left some: the panel's destination tiles.
@MainActor func memberPaneTiles(_ setup: AssistantSetup, go: @escaping (MemberRoute) -> Void) -> [RiffetPaneAction] {
    var tiles = [AssistantPage.memory, .rules, .abilities].map { page in
        RiffetPaneAction(symbol: page.symbol, title: page.title) { go(.page(page)) }
    }
    if !setup.files.isEmpty { tiles.append(RiffetPaneAction(symbol: "folder", title: String(localized: "文件", bundle: .riffet)) { go(.files) }) }
    return tiles
}

/// The member's conversations: the main one and the ones others called, three at most.
struct MemberSessionsSection: View {
    let workbench: Workbench
    let member: AgentMember
    let currentID: String?
    let go: (MemberRoute) -> Void
    let open: (String) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let all = MemberSessionList.ordered(member: member, workbench: workbench)
        if !all.isEmpty {
            let running = all.count { $0.state.isActive }
            let figure = running > 0 ? String(localized: "\(Int32(running)) 个运行中 · 共 \(Int32(all.count))", bundle: .riffet) : String(localized: "共 \(Int32(all.count))", bundle: .riffet)
            Section {
                ForEach(all.prefix(3), id: \.id) { session in
                    MemberSessionRow(workbench: workbench, member: member, session: session, current: session.id == currentID, compact: true,
                                     groupEdges: (session.id == all.first?.id, all.count <= 3 && session.id == all.last?.id)) { open(session.id) }
                }
                if all.count > 3 {
                    Button { go(.sessions) } label: {
                        HStack(spacing: 8) {
                            Text(String(localized: "全部 \(all.count) 个", bundle: .riffet)).riffetFont(.body).foregroundStyle(palette.fg)
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg4)
                        }.contentShape(Rectangle())
                    }.riffetGroupedPress(first: false, last: true)
                }
            } header: { RiffetSectionTitle(String(localized: "会话", bundle: .riffet), figure: figure) }
        }
    }
}

enum MemberSessionList {
    /// The main conversation first, then the rest newest first.
    @MainActor static func ordered(member: AgentMember, workbench: Workbench) -> [Session] {
        let all = memberSessions(member: member, sessions: workbench.list.sessions)
        guard let main = memberMain(member: member, projects: workbench.list.projects, sessions: workbench.list.sessions) else { return all }
        return [main] + all.filter { $0.id != main.id }
    }
}

/// One conversation of a member. In the panel ([compact]): what it is doing, its title on up to two lines, 当前 or when it
/// last moved (mobile.md §2.7). In the full list: who started it and when, the 当前 badge or its mark.
struct MemberSessionRow: View {
    let workbench: Workbench
    let member: AgentMember
    let session: Session
    let current: Bool
    let compact: Bool
    let groupEdges: (first: Bool, last: Bool)?
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        let title = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        let button = Button(action: action) {
            if compact {
                RiffetPaneItemLabel(status: session.state.isActive && session.state != .waiting ? .running : session.state == .failed ? .failed : .done,
                                    title: title,
                                    value: current ? String(localized: "当前", bundle: .riffet)
                                        : ServerTime.date(SidebarModelKt.activityAt(session: session)).map { relativeTimeLabel($0) })
            } else {
                full(title)
            }
        }
        if let groupEdges {
            button.riffetGroupedPress(first: groupEdges.first, last: groupEdges.last)
        } else {
            button.buttonStyle(RiffetRowPressStyle(radius: 0))
        }
    }

    private func full(_ title: String) -> some View {
        let initiator = MemberInitiator(session: session, workbench: workbench)
        let mark = memberSessionMark(session)
        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
                HStack(spacing: 4) {
                    InitiatorAvatar(workbench: workbench, initiator: initiator, size: 14)
                    Text("\(initiator.name) · \(sessionRowTime(session.createdAt))").riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            if current {
                Text(String(localized: "当前", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
            } else if mark != .none {
                MemberMark(mark: mark)
            } else {
                Text(sessionRowTime(SidebarModelKt.activityAt(session: session))).riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
            }
        }
        .padding(.vertical, RiffetMetrics.floatingGap)
        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
    }
}

/// Every conversation of the member, by day.
struct MemberSessionsPage: View {
    let workbench: Workbench
    let member: AgentMember
    let currentID: String?
    let open: (String) -> Void
    var body: some View {
        let groups = MemberDayGroups.make(MemberSessionList.ordered(member: member, workbench: workbench))
        RiffetList {
            ForEach(groups, id: \.title) { group in
                Section {
                    ForEach(group.sessions, id: \.id) { session in
                        MemberSessionRow(workbench: workbench, member: member, session: session, current: session.id == currentID, compact: false,
                                         groupEdges: (session.id == group.sessions.first?.id, session.id == group.sessions.last?.id)) { open(session.id) }
                    }
                } header: { RiffetSectionTitle(group.title) }
            }
        }
        .navigationTitle(String(localized: "会话", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
    }
}

enum MemberDayGroups {
    struct Group { let title: String; let sessions: [Session] }
    /// 今天, 昨天, then the rest, by the day of the last activity.
    static func make(_ sessions: [Session]) -> [Group] {
        let calendar = Calendar.current
        let buckets = Dictionary(grouping: sessions) { session -> Int in
            guard let date = ServerTime.date(SidebarModelKt.activityAt(session: session)) else { return 2 }
            return calendar.isDateInToday(date) ? 0 : calendar.isDateInYesterday(date) ? 1 : 2
        }
        let titles = [String(localized: "今天", bundle: .riffet), String(localized: "昨天", bundle: .riffet), String(localized: "更早", bundle: .riffet)]
        return titles.indices.compactMap { index in buckets[index].map { Group(title: titles[index], sessions: $0) } }
    }
}

/// The facts that say what the member runs on and where: its Agent with the model, its permission mode when known, its
/// scope, and 委托 once some are active (Android `MemberPaneFacts`).
struct MemberFactRows: View {
    let workbench: Workbench
    let member: AgentMember
    let setup: AssistantSetup
    var permission: String? = nil
    let go: (MemberRoute) -> Void

    var body: some View {
        let active = setup.delegations?.filter { $0.state == "active" }.count ?? 0
        Section {
            if let agent = agentLine { RiffetValueRow(label: "Agent", value: agent) }
            if let permission, !permission.isEmpty { RiffetValueRow(label: String(localized: "权限模式", bundle: .riffet), value: permission) }
            RiffetValueRow(label: String(localized: "范围", bundle: .riffet), value: scopeLine)
            if active > 0 {
                Button { go(.delegations) } label: { SettingsRowLabel(title: String(localized: "委托", bundle: .riffet), value: "\(active)").contentShape(Rectangle()) }
                    .riffetGroupedPress(first: false, last: true)
            }
        } header: { RiffetSectionTitle(String(localized: "详情", bundle: .riffet)) }
    }

    private var agentLine: String? {
        guard let target = member.target, let wire = target.backendId else { return nil }
        let label = workbench.agentLabel(wire)
        return [label, target.model].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
    private var scopeLine: String {
        switch member.scope.kind {
        case "global": String(localized: "全局", bundle: .riffet)
        case "project":
            (member.scope.projectIds ?? [member.projectId]).compactMap { workbench.project($0)?.name }.joined(separator: "、")
        default: String(localized: "个人", bundle: .riffet)
        }
    }
}

/// 「4 小时前创建 · 5 分钟前活动」 for a member: when it was made and when one of its conversations last moved.
@MainActor func memberFootnote(_ member: AgentMember, workbench: Workbench) -> String? {
    let now = Date.now
    guard let created = ServerTime.date(member.createdAt).map({ relativeTimeAgo($0, now: now) }) else { return nil }
    let latest = memberSessions(member: member, sessions: workbench.list.sessions).compactMap { ServerTime.date(SidebarModelKt.activityAt(session: $0)) }.max()
    guard let latest else { return String(localized: "\(created)创建", bundle: .riffet) }
    return String(localized: "\(created)创建 · \(relativeTimeAgo(latest, now: now))活动", bundle: .riffet)
}

// MARK: - Panel of a fresh member

/// The panel of a member's own page, which has no conversation open (Android `MemberPaneStandalone`): its head (avatar,
/// name, 职责), its tiles, conversations, facts and footnote; 归档, 置顶成员 and 删除 under the bar's ⋯. A sheet from its
/// page, closed by swiping it down.
struct MemberPanel: View {
    let workbench: Workbench
    let member: AgentMember
    let setup: AssistantSetup
    let open: (String) -> Void
    let onDeleted: () -> Void
    @State private var route: MemberRoute?
    @State private var scroll = RiffetPaneScroll()
    @State private var confirming = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        NavigationStack {
            RiffetPaneList(scroll: scroll) {
                Section {
                    RiffetPaneIdentity(title: member.name, subtitle: member.description_, scroll: scroll) {
                        MemberAvatarView(workbench: workbench, member: member, size: RiffetSidePanes.avatar)
                    }
                }
                Section { RiffetPaneTiles(actions: memberPaneTiles(setup) { route = $0 }) }
                MemberSessionsSection(workbench: workbench, member: member, currentID: nil, go: { route = $0 }, open: { dismiss(); open($0) })
                MemberFactRows(workbench: workbench, member: member, setup: setup) { route = $0 }
                if let footnote = memberFootnote(member, workbench: workbench) { Section { RiffetPaneFootnote(text: footnote) } }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    RiffetPaneBarTitle(title: member.name, scroll: scroll) { MemberAvatarView(workbench: workbench, member: member, size: RiffetSidePanes.barMark) }
                }
                ToolbarItem(placement: .topBarTrailing) { more }
            }
            .navigationDestination(item: $route) { target in
                MemberRouteDestination(workbench: workbench, member: member, setup: setup, route: target, currentID: nil, open: { dismiss(); open($0) })
            }
        }
        .confirmationDialog(String(localized: "删除成员「\(member.name)」？", bundle: .riffet), isPresented: $confirming, titleVisibility: .visible) {
            Button(String(localized: "删除", bundle: .riffet), role: .destructive) { Task { if await workbench.delete(member) { dismiss(); onDeleted() } } }
        } message: { Text(String(localized: "保留历史会话记录，不再出现在团队列表中。", bundle: .riffet)) }
        // Pages pushed in here stand on the sheet's material too (RiffetList).
        .environment(\.riffetPanelSheet, true)
        .riffetToastHost()
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .task { await setup.refresh(workbench.api) }
    }

    /// 归档 takes the member out of the list, so it leaves the page like 删除; the default member can be neither.
    private var more: some View {
        let pinned = member.pinned?.boolValue == true
        return Menu {
            if !member.isDefault {
                Button(String(localized: "归档", bundle: .riffet), systemImage: "archivebox") {
                    Task { if await workbench.archive(member) { dismiss(); onDeleted() } }
                }
            }
            Button(pinned ? String(localized: "取消置顶成员", bundle: .riffet) : String(localized: "置顶成员", bundle: .riffet), systemImage: pinned ? "pin.slash" : "pin") {
                Task { await workbench.setPinned(member, !pinned) }
            }
            if !member.isDefault {
                Divider()
                Button(String(localized: "删除成员…", bundle: .riffet), systemImage: "trash", role: .destructive) { confirming = true }
            }
        } label: { Image(systemName: "ellipsis").accessibilityLabel(String(localized: "更多", bundle: .riffet)) }
    }
}

// MARK: - Files

/// The files the member left in its `files/` folder; a tap downloads one and previews it.
struct MemberFilesView: View {
    let workbench: Workbench
    let member: AgentMember
    let setup: AssistantSetup
    @State private var preview: ProjectTempCopy?
    @State private var loading: String?
    @Environment(\.palette) private var palette

    var body: some View {
        RiffetList {
            ForEach(setup.files, id: \.path) { file in
                Button { Task { await show(file) } } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(file.path).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1).truncationMode(.middle)
                            Text(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file)).riffetFont(.caption).foregroundStyle(palette.fg3)
                        }
                        Spacer(minLength: 8)
                        if loading == file.path { ProgressView() }
                    }.contentShape(Rectangle())
                }.riffetGroupedPress(first: file.path == setup.files.first?.path, last: file.path == setup.files.last?.path)
            }
        }
        .navigationTitle(String(localized: "文件", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: Binding(get: { preview != nil }, set: { if !$0 { preview = nil } })) {
            if let preview { FilePreview(url: preview.url, title: preview.url.lastPathComponent) }
        }
    }

    private func show(_ file: AgentMemberFile) async {
        guard loading == nil, let api = workbench.api, let url = URL(string: api.memberFileUrl(id: member.id, path: file.path)) else { return }
        loading = file.path
        defer { loading = nil }
        do { preview = ProjectTempCopy(url: try await workbench.resources.file(for: url, name: (file.path as NSString).lastPathComponent)) }
        catch { RiffetToastCenter.shared.error(error.riffetMessage) }
    }
}
