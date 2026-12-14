import SwiftUI
import RiffetKit

/*
 * The phone's left panel (mobile.md §2.7「左侧栏」, DECISIONS 2026-12-07「手机侧栏」). The iPhone opens it as a system
 * sheet from the new-session page's menu rather than as an edge drawer, which would fight the system's back swipe
 * (ios.md §3.1). Android's is `ui/app/WorkbenchDrawer.kt`.
 *
 * On top, fixed: the server and its state, with a menu for switching or pairing. In the middle, scrolling: 收藏的文件夹, 用量 (each Agent's tightest quota window and the
 * last 30 days' sessions) and 最近项目. At the foot, fixed on its own card: 下载, 终端会话 and 扩展.
 */
struct WorkbenchPanel: View {
    /// Nil before any server is paired: the panel is the server line alone.
    let workbench: Workbench?
    /// Starts a session in a project on the new-session page; the panel closes.
    let startIn: (String) -> Void
    /// What the page opens once the panel has gone: the terminal conversations to continue, the downloads.
    let after: (After) -> Void
    /// The page's project is held (attachments uploaded for it, a send under way): recent projects and favourites
    /// don't start anything, as the page's own switcher doesn't.
    var projectLocked = false

    enum After { case terminalSessions, downloads }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var path: [Page] = []
    @State private var favorites = FolderFavoritesModel()
    @State private var recent: [RecentProject] = []
    @State private var opening: String?
    @State private var error: String?
    @State private var paneScroll = RiffetPaneScroll()
    @State private var favoritesScroll = RiffetPaneScroll()

    enum Page: Hashable { case favorites, stats, extensions, pair(String?) }

    var body: some View {
        NavigationStack(path: $path) {
            VStack(spacing: 0) {
                serverRow
                middle
                // Every entry at the foot acts on a server.
                if workbench != nil { foot }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Page.self) { page in destination(page) }
        }
        // The system sheet's own material (Liquid Glass on iOS 26), as every panel: no page colour, no paper; the
        // pages pushed in here stand on it too.
        .environment(\.riffetPanelSheet, true)
        .presentationDetents([.large])
        .task(id: workbench?.baseURL) {
            guard let workbench else { return }
            await favorites.load(workbench.api)
        }
        .task(id: workbench.map(DrawerFigures.readKey)) {
            guard let workbench else { return }
            await DrawerFigures.of(workbench.baseURL).refresh(workbench)
        }
        .task(id: listKey) { await readRecent() }
    }

    // MARK: - Server

    private var current: PairedServer? { model.pairedServers.first(where: model.isCurrent) }
    private var others: [PairedServer] { model.pairedServers.filter { !model.isCurrent($0) }.sorted { $0.lastUsedAt > $1.lastUsedAt } }
    /// The name the new-session page shows: the host the server reports, the paired record's until the list arrives.
    private var serverName: String {
        guard let workbench else { return "Riffet" }
        return HomeServersKt.selfServerName(list: workbench.homeList) ?? current?.displayName ?? workbench.baseURL.host() ?? ""
    }

    /// The server's state, not a conversation's; only the exceptions are worded.
    private var state: (color: Color, label: String?) {
        guard let workbench else { return (palette.fg4, String(localized: "未连接", bundle: .riffet)) }
        switch workbench.listConnection {
        case is ConnectionViewCurrent: return (palette.success, nil)
        case is ConnectionViewNoNetwork: return (palette.fg3, String(localized: "无网络", bundle: .riffet))
        case is ConnectionViewOffline: return (palette.warning, String(localized: "服务器离线", bundle: .riffet))
        case is ConnectionViewDisconnected: return (palette.danger, String(localized: "连接已断开", bundle: .riffet))
        default: return (palette.fg3, nil)
        }
    }

    @ViewBuilder private var serverRow: some View {
        let line = HStack(spacing: RiffetMetrics.terminalInset) {
            Circle().fill(state.color).frame(width: RiffetSidePanes.serverDot, height: RiffetSidePanes.serverDot)
            Text(serverName).riffetFont(.barTitle).foregroundStyle(palette.fg).lineLimit(1)
            if !model.pairedServers.isEmpty {
                Image(systemName: "chevron.down").riffetFont(.caption, weight: .semibold).foregroundStyle(palette.fg3)
            }
            Spacer(minLength: RiffetMetrics.terminalInset)
            if let label = state.label { Text(label).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
        }
        // The dot sits on the left edge of the cards' row icons.
        .padding(.horizontal, RiffetMetrics.pageInset + RiffetMetrics.groupInset)
        .frame(minHeight: RiffetSidePanes.serverHeight)
        .contentShape(Rectangle())
        Group {
            if model.pairedServers.isEmpty {
                Button { path.append(.pair(nil)) } label: { line }
                    .buttonStyle(RiffetDimPressStyle())
                    .disabled(model.connectionBusy)
                    .accessibilityLabel(String(localized: "配对新服务器", bundle: .riffet))
            } else {
                Menu {
                    Section(String(localized: "已配对服务器", bundle: .riffet)) {
                        ForEach([current].compactMap { $0 } + others, id: \.origin) { server in
                            Button { pick(server) } label: {
                                if model.isCurrent(server) { Label(serverName, systemImage: "checkmark") }
                                else { Text(server.displayName) }
                            }
                        }
                    }
                    if let workbench, !workbench.linkedServers.isEmpty {
                        Menu(String(localized: "互联服务器", bundle: .riffet), systemImage: "link") {
                            ForEach(workbench.linkedServers, id: \.id) { server in
                                Text(verbatim: "\(server.name) · \(workbench.linkedServerStatus(server))")
                            }
                        }
                    }
                    Button(String(localized: "配对新服务器", bundle: .riffet), systemImage: "qrcode.viewfinder") {
                        path.append(.pair(nil))
                    }
                } label: { line }
                .buttonStyle(RiffetDimPressStyle())
                .disabled(model.connectionBusy)
                .accessibilityIdentifier("panelServerSwitcher")
            }
        }
        .padding(.top, RiffetSidePanes.serverTop + RiffetMetrics.floatingGap)
    }

    private func pick(_ server: PairedServer) {
        guard !model.isCurrent(server) else { return }
        Task {
            if await model.switchServer(server) { dismiss() }
            else if model.serverFailures[server.origin] == String(localized: "需重新配对", bundle: .riffet) { path.append(.pair(server.origin)) }
        }
    }

    // MARK: - Middle

    private var figures: DrawerFigures? { workbench.map { DrawerFigures.of($0.baseURL) } }
    private var shownFavorites: [FolderFavorite] { favorites.byRecentUse }

    private var middle: some View {
        RiffetPaneList(scroll: paneScroll) {
            if let error { RiffetNotice.section(.error, error) }
            if !shownFavorites.isEmpty {
                Section {
                    NavigationLink(value: Page.favorites) {
                        row(String(localized: "收藏的文件夹", bundle: .riffet), value: shownFavorites.count.formatted()) { icon("star") }
                    }
                }
            }
            // With nothing kept yet the section holds its place from the start, 统计's value a placeholder until the
            // first read lands, so 最近项目 does not move down under the finger.
            if let figures, !figures.quotas.isEmpty || figures.sessions != nil || figures.pending {
                Section {
                    ForEach(figures.quotas) { quota in
                        NavigationLink(value: Page.stats) {
                            row([workbench?.agentLabel(quota.agent) ?? quota.label, quota.plan].compactMap { $0 }.joined(separator: " · "),
                                value: quota.left, tone: quota.leftPercent <= 0 ? palette.danger : quota.leftPercent < 20 ? palette.warning : nil) {
                                AgentGlyph(agent: quota.agent, size: RiffetMetrics.pageInset + 2, color: agentMarkColor(quota.agent, palette))
                            }
                        }
                    }
                    if let sessions = figures.sessions {
                        NavigationLink(value: Page.stats) {
                            row(String(localized: "统计", bundle: .riffet), value: String(localized: "近 30 天 \(sessions.formatted()) 个会话", bundle: .riffet)) { icon("chart.bar") }
                        }
                    } else if figures.pending {
                        NavigationLink(value: Page.stats) {
                            row(String(localized: "统计", bundle: .riffet), value: nil) { icon("chart.bar") } trailing: {
                                Text(verbatim: String(repeating: "0", count: 12)).riffetFont(.caption).redacted(reason: .placeholder).accessibilityHidden(true)
                            }
                        }
                    }
                } header: { RiffetSectionTitle(String(localized: "用量", bundle: .riffet)) }
                .transition(.opacity)
            }
            if !recent.isEmpty {
                Section {
                    ForEach(recent) { project in
                        Button { startIn(project.id); dismiss() } label: {
                            row(project.name, value: nil) { icon("folder") } trailing: {
                                if project.running > 0 {
                                    HStack(spacing: RiffetMetrics.terminalInset) {
                                        RunningArc(color: palette.accent).frame(width: RiffetMetrics.groupGap, height: RiffetMetrics.groupGap)
                                        Text(project.running.formatted()).riffetFont(.caption).monospacedDigit().foregroundStyle(palette.fg3)
                                    }
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .disabled(projectLocked)
                    }
                } header: { RiffetSectionTitle(String(localized: "最近项目", bundle: .riffet)) }
            }
        }
        .animation(RiffetMotion.effects, value: figures?.quotas.isEmpty == false || figures?.sessions != nil || figures?.pending == true)
        .safeAreaPadding(.top, RiffetSidePanes.tilesTop - RiffetMetrics.floatingGap)
        .mask {
            // The middle fades out under the server line and above the foot card; no line.
            VStack(spacing: 0) {
                LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: RiffetSidePanes.fadeTop)
                Color.black
                LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: RiffetSidePanes.fadeBottom)
            }
        }
    }

    // MARK: - Foot

    private var foot: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        return VStack(spacing: 0) {
            footRow(String(localized: "下载", bundle: .riffet), symbol: "arrow.down.to.line") { dismiss(); after(.downloads) }
            footRow(String(localized: "终端会话", bundle: .riffet), symbol: "terminal") { dismiss(); after(.terminalSessions) }
            footRow(String(localized: "扩展", bundle: .riffet), symbol: "puzzlepiece.extension") { path.append(.extensions) }
        }
        .background(palette.paneCard, in: shape)
        .clipShape(shape)
        .padding(.horizontal, RiffetMetrics.pageInset)
        .padding(.top, RiffetSidePanes.footTop)
        .padding(.bottom, RiffetMetrics.floatingGap)
    }

    private func footRow(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            row(title, value: nil) { icon(symbol) }
                .padding(.horizontal, RiffetMetrics.groupInset)
                .frame(minHeight: RiffetMetrics.settingsRowHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(RiffetRowPressStyle(radius: 0))
    }

    // MARK: - Rows

    private func icon(_ symbol: String) -> some View {
        Image(systemName: symbol).riffetFont(.body).foregroundStyle(palette.fg2).accessibilityHidden(true)
    }

    private func row<Leading: View>(_ title: String, value: String?, tone: Color? = nil, @ViewBuilder leading: () -> Leading) -> some View {
        row(title, value: value, tone: tone, leading: leading) { EmptyView() }
    }

    /// One line: a mark in the icon column, the title, and at the end a value (or `trailing`). Only a running-low value
    /// takes a colour, and it alone is set heavier.
    private func row<Leading: View, Trailing: View>(_ title: String, value: String?, tone: Color? = nil,
                                                    @ViewBuilder leading: () -> Leading, @ViewBuilder trailing: () -> Trailing) -> some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            leading().frame(width: RiffetMetrics.iconSlot)
            Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: RiffetMetrics.floatingGap)
            if let value {
                Text(value).riffetFont(.caption, weight: tone == nil ? nil : .semibold).monospacedDigit()
                    .foregroundStyle(tone ?? palette.fg3).lineLimit(1)
            }
            trailing()
        }
        .accessibilityElement(children: .combine)
    }

    // MARK: - Pages

    @ViewBuilder private func destination(_ page: Page) -> some View {
        switch page {
        case .favorites:
            RiffetPaneList(scroll: favoritesScroll) {
                ForEach(shownFavorites, id: \.id) { favorite in
                    Button { Task { await open(favorite) } } label: {
                        HStack {
                            FolderFavoriteLabel(favorite: favorite)
                            if opening == favorite.id { ProgressView() }
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(opening != nil || !favorite.exists || projectLocked)
                }
            }
            .navigationTitle(String(localized: "收藏的文件夹", bundle: .riffet))
            .navigationBarTitleDisplayMode(.inline)
        case .stats:
            if let workbench { NativeStatsView(workbench: workbench) }
        case .extensions:
            if let workbench { NativeExtensionsView(workbench: workbench) }
        case let .pair(origin):
            PairingView(model: model, initialServer: origin.flatMap { id in model.pairedServers.first { $0.origin == id } },
                        initialAddress: origin == nil ? "" : nil)
        }
    }

    /// A favourite becomes the project in one tap and the next session starts there.
    private func open(_ favorite: FolderFavorite) async {
        guard let workbench, opening == nil else { return }
        opening = favorite.id; error = nil
        defer { opening = nil }
        do {
            let project = try await workbench.store.openDirectory(path: favorite.path)
            startIn(project.id)
            dismiss()
        } catch {
            self.error = error.riffetMessage
            path.removeAll()
        }
    }

    // MARK: - Recent projects

    struct RecentProject: Identifiable, Equatable {
        let id: String
        let name: String
        let running: Int
    }

    /// The list's identity: the workbench publishes a new list object for every change, and only then.
    private var listKey: HeldIdentity? { workbench.map { HeldIdentity($0.homeList) } }

    /// This server's projects with sessions, newest activity first (worktrees under their origin), at most seven, each
    /// with what runs in it now. Worked out away from the main thread: the list can hold thousands of sessions.
    private func readRecent() async {
        guard let workbench else { recent = []; return }
        let list = workbench.homeList
        let limit = Int(RiffetSidePanes.recentProjects)
        let found = await Task.detached(priority: .userInitiated) { () -> [RecentProject] in
            let local = Set(HomeServersKt.projectsForServer(projects: list.projects, objectServers: list.objectServers, serverId: "").map(\.id))
            return SidebarModelKt.visibleGroups(projects: list.projects, sessions: list.sessions, query: "", showArchived: false)
                .filter { local.contains($0.project.id) && !$0.sessions.isEmpty }
                .map { group in (group, group.sessions.map { ServerTime.date(SidebarModelKt.activityAt(session: $0))?.timeIntervalSince1970 ?? 0 }.max() ?? 0) }
                .sorted { $0.1 > $1.1 }
                .prefix(limit)
                .map { group, _ in RecentProject(id: group.project.id, name: group.project.name, running: group.sessions.filter { SidebarModelKt.isRunningSession(session: $0) }.count) }
        }.value
        // The detached work runs on when the task is cancelled: a slower read of an older list must not land last.
        guard !Task.isCancelled else { return }
        if found != recent { recent = found }
    }
}
