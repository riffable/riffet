import SwiftUI
import RiffetKit

/*
 * The phone's left panel (mobile.md §2.7「左侧栏」, DECISIONS 2026-12-07「手机侧栏」). The iPhone opens it as a system
 * sheet from the new-session page's menu rather than as an edge drawer, which would fight the system's back swipe
 * (ios.md §3.1). Android's is `ui/app/WorkbenchDrawer.kt`.
 *
 * On top, fixed: the server and its state, with a menu for switching or pairing. In the middle, scrolling: 收件箱
 * (up to 4 pending items + full inbox destination), 收藏的文件夹 and 用量 (each Agent's tightest quota window and the
 * last 30 days' sessions). At the foot, fixed on its own card: 下载, 终端会话 and 插件中心.
 */
struct WorkbenchPanel: View {
    /// Nil before any server is paired: the panel is the server line alone.
    let workbench: Workbench?
    /// Starts a session in a project on the new-session page; the panel closes.
    let startIn: (String) -> Void
    /// What the page opens once the panel has gone: the terminal conversations to continue, the downloads.
    let after: (After) -> Void
    /// The page's project is held (attachments uploaded for it, a send under way): favourites
    /// don't start anything, as the page's own switcher doesn't.
    var projectLocked = false

    enum After { case terminalSessions, downloads, session(String, Bool), approval(String, String) }

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var path: [Page] = []
    @State private var favorites = FolderFavoritesModel()
    @State private var opening: String?
    @State private var error: String?
    @State private var paneScroll = RiffetPaneScroll()
    @State private var favoritesScroll = RiffetPaneScroll()

    enum Page: Hashable { case inbox, favorites, stats, plugins, pair(String?), session(String, Bool), approval(String, String) }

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
        .riffetToastHost()
        .presentationDetents([.large])
        .task(id: workbench?.baseURL) {
            guard let workbench else { return }
            await favorites.load(workbench.api)
        }
        .task(id: workbench.map(DrawerFigures.readKey)) {
            guard let workbench else { return }
            await DrawerFigures.of(workbench.baseURL).refresh(workbench)
        }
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
            if let workbench {
                inboxSection(workbench)
            }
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
        }
        .animation(RiffetMotion.effects, value: figures?.quotas.isEmpty == false || figures?.sessions != nil || figures?.pending == true)
        .safeAreaPadding(.top, RiffetSidePanes.tilesTop - RiffetMetrics.floatingGap)
    }

    // MARK: - Foot

    private var foot: some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        return VStack(spacing: 0) {
            footRow(String(localized: "下载", bundle: .riffet), symbol: "arrow.down.to.line") { dismiss(); after(.downloads) }
            footRow(String(localized: "终端会话", bundle: .riffet), symbol: "terminal") { dismiss(); after(.terminalSessions) }
            footRow(String(localized: "插件中心", bundle: .riffet), symbol: "square.grid.2x2") { path.append(.plugins) }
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

    @ViewBuilder private func inboxSection(_ workbench: Workbench) -> some View {
        let snapshot = InboxStoreKt.buildInboxSnapshot(
            list: workbench.list,
            inbox: workbench.inbox.state,
            approvals: workbench.plugins.allApprovals,
            filter: .pending,
            query: "",
            nowMillis: Int64(Date().timeIntervalSince1970 * 1000)
        )
        let preview = snapshot.preview(limit: 4)
        let hasUrgentAction = snapshot.actionItems.contains { !($0 is InboxEntry_ReviewSession) }
        Section {
            NavigationLink(value: Page.inbox) {
                row(
                    String(localized: "收件箱", bundle: .riffet),
                    value: snapshot.pendingCount > 0 ? (snapshot.pendingCount > 99 ? "99+" : Int(snapshot.pendingCount).formatted()) : nil,
                    tone: hasUrgentAction ? palette.warning : nil
                ) { icon("tray") }
            }
            ForEach(preview, id: \.key) { entry in
                inboxPreviewRow(entry, workbench: workbench)
            }
        }
    }

    @ViewBuilder private func inboxPreviewRow(_ entry: InboxEntry_, workbench: Workbench) -> some View {
        if let waiting = entry as? InboxEntry_WaitingSession {
            Button { dismiss(); after(.session(waiting.entry.session.id, true)) } label: {
                row(waiting.entry.session.shownTitle, value: String(localized: "等待你", bundle: .riffet), tone: palette.warning) {
                    previewMark(workbench: workbench, member: waiting.entry.member, agent: waiting.entry.session.agent, symbol: "bubble.left")
                }
            }.buttonStyle(.plain)
        } else if let q = entry as? InboxEntry_Question {
            Button { path.append(.inbox) } label: {
                row(q.sourceLabel.isEmpty ? String(localized: "会话", bundle: .riffet) : q.sourceLabel,
                    value: String(localized: "要你回答", bundle: .riffet), tone: palette.accent) {
                    previewMark(workbench: workbench, member: q.member, agent: q.agent, symbol: "questionmark.bubble")
                }
            }.buttonStyle(.plain)
        } else if let approval = entry as? InboxEntry_Approval {
            Button { dismiss(); after(.approval(approval.entry.serverId, approval.entry.approval.key)) } label: {
                row(approval.entry.approval.title, value: String(localized: "待你确认", bundle: .riffet), tone: palette.warning) {
                    icon("checkmark.shield")
                }
            }.buttonStyle(.plain)
        } else if let review = entry as? InboxEntry_ReviewSession {
            Button { dismiss(); after(.session(review.entry.session.id, false)) } label: {
                row(review.entry.session.shownTitle, value: String(localized: "待验收", bundle: .riffet)) {
                    previewMark(workbench: workbench, member: review.entry.member, agent: review.entry.session.agent, symbol: "checkmark.circle")
                }
            }.buttonStyle(.plain)
        } else if let failed = entry as? InboxEntry_FailedSession {
            let interrupted = failed.entry.session.state == .interrupted
            Button { dismiss(); after(.session(failed.entry.session.id, false)) } label: {
                row(failed.entry.session.shownTitle,
                    value: interrupted ? String(localized: "已中断", bundle: .riffet) : String(localized: "失败", bundle: .riffet),
                    tone: interrupted ? palette.warning : palette.danger) {
                    previewMark(workbench: workbench, member: failed.entry.member, agent: failed.entry.session.agent, symbol: "exclamationmark.circle")
                }
            }.buttonStyle(.plain)
        } else if let done = entry as? InboxEntry_CompletedSession {
            Button { dismiss(); after(.session(done.entry.session.id, false)) } label: {
                row(done.entry.session.shownTitle, value: String(localized: "已完成", bundle: .riffet)) {
                    previewMark(workbench: workbench, member: done.entry.member, agent: done.entry.session.agent, symbol: "checkmark.circle")
                }
            }.buttonStyle(.plain)
        } else if let noticeItem = entry as? InboxEntry_Notice {
            let who = noticeItem.member?.name
                ?? (noticeItem.notice.senderName?.isEmpty == false ? noticeItem.notice.senderName : nil)
                ?? (noticeItem.sessionTitle?.isEmpty == false ? noticeItem.sessionTitle : nil)
                ?? String(localized: "成员消息", bundle: .riffet)
            Button {
                if !noticeItem.notice.sessionId.isEmpty { dismiss(); after(.session(noticeItem.notice.sessionId, false)) }
                else { path.append(.inbox) }
            } label: {
                row(who, value: nil) {
                    previewMark(workbench: workbench, member: noticeItem.member, agent: noticeItem.agent, symbol: "bell")
                }
            }.buttonStyle(.plain)
        }
    }

    @ViewBuilder private func previewMark(workbench: Workbench, member: AgentMember?, agent: String?, symbol: String) -> some View {
        if let member {
            MemberAvatarView(workbench: workbench, member: member, size: RiffetMetrics.iconSlot)
        } else if let agent, !agent.isEmpty {
            AgentGlyph(agent: agent, size: RiffetMetrics.pageInset + 2, color: agentMarkColor(agent, palette) ?? palette.fg2)
        } else {
            icon(symbol)
        }
    }

    // MARK: - Pages

    @ViewBuilder private func destination(_ page: Page) -> some View {
        switch page {
        case .inbox:
            if let workbench {
                InboxView(
                    workbench: workbench,
                    onOpenSession: { id, focus in path.append(.session(id, focus)) },
                    onOpenApproval: { entry in path.append(.approval(entry.serverId, entry.approval.key)) }
                )
                .environment(\.riffetPanelSheet, false)
            }
        case let .session(id, focus):
            if let workbench {
                ConversationView(workbench: workbench, sessionID: id, focusApproval: focus)
                    .id(id)
                    .environment(\.riffetPanelSheet, false)
            }
        case let .approval(serverID, key):
            if let workbench {
                PluginApprovalView(workbench: workbench, serverID: serverID, key: key)
                    .id(serverID + "|" + key)
                    .environment(\.riffetPanelSheet, false)
            }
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
        case .plugins:
            if let workbench { PluginListView(workbench: workbench) }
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
}
