import AppKit
import SwiftUI
import RiffetKit

/// The workbench's sidebar: a header, the main actions, a scrolling list of conversations and a
/// footer, all drawn here instead of by `List(.sidebar)`. The data is `WorkbenchSidebar`'s groups and
/// buckets. The window's chrome paints the column behind it.
struct CustomSidebar: View {
    let workbench: Workbench
    @Environment(\.palette) private var palette
    @AppStorage(WorkbenchSidebar.collapsedProjectsKey) private var collapsed = ""
    @State private var renaming: Session?
    @State private var renameText = ""
    @State private var taggingSession: Session?
    @State private var browsing = false
    @State private var addError: String?
    @State private var favorites = FolderFavoritesModel()
    @State private var moreAnchor = MenuAnchor()
    @FocusState private var inlineFilterFocused: Bool
    @Environment(\.openSettings) private var openSettings

    init(workbench: Workbench) { self.workbench = workbench }

    var body: some View {
        let style = DisplayPreferences.shared.style
        let tree = workbench.sidebar.layout == "PROJECT"
        VStack(spacing: 0) {
            treeHeader(style)
            treeActions(style)
            // The team, the list's header and the list scroll as one, as on the web: a fixed team
            // block kept a third of the column still while the conversations moved under it.
            list(style, tree: tree)
                .mask {
                    VStack(spacing: 0) {
                        Color.black
                        LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                            .frame(height: Space.lg)
                    }
                }
            CustomSidebarFooter(workbench: workbench)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // Opening a project at a favorite stamps it on the server; the list moves with the projects.
        .task(id: workbench.projects.map(\.id)) { await favorites.load(workbench.host.api) }
        .sidebarDialogs(
            workbench: workbench, renaming: $renaming, renameText: $renameText,
            tagging: $taggingSession, browsing: $browsing, addError: $addError
        )
    }

    // MARK: Header

    private func toggleButton() -> some View { SidebarToggleButton(workbench: workbench) }

    /// The top row runs level with the traffic lights (`CustomChrome.titleRow`).
    private func headerHeight(_ style: StyleSpec) -> CGFloat { CustomChrome.titleRow(style) }

    /// The traffic lights and the sidebar's toggle, nothing between them: a mark beside the lights
    /// read as a fourth button, and the new-conversation page already carries the brand.
    private func treeHeader(_ style: StyleSpec) -> some View {
        HStack(spacing: Space.sm) {
            Spacer(minLength: 0)
            toggleButton()
        }
        .padding(.leading, CustomChrome.trafficLights + Space.sm)
        .padding(.trailing, Space.md)
        .frame(height: headerHeight(style))
    }

    // MARK: Actions

    private var destinations: (pinned: [WorkbenchPage], more: [WorkbenchPage]) { workbench.sidebarDestinations }

    /// [page]'s row is drawn selected: the page is open, or a click picked it and it opens next frame.
    private func shows(_ page: WorkbenchPage) -> Bool {
        workbench.sidebar.picked.map { $0 == "page:" + page.rawValue } ?? workbench.shows(page)
    }

    private func treeActions(_ style: StyleSpec) -> some View {
        // The same height and pitch as the conversations below, as on the web.
        VStack(spacing: 0) {
            CustomNavRow(symbol: "square.and.pencil", title: String(localized: "新会话"), style: style) { workbench.showHome() }
                .tip("新会话 (⌘N)")
            CustomNavRow(symbol: "magnifyingglass", title: String(localized: "搜索内容"), trailing: "⌘K", style: style) {
                workbench.sidebar.searchRequested = .titles
            }
            .tip("搜索内容 (⌘K)")
            ForEach(destinations.pinned, id: \.self) { page in
                CustomNavRow(symbol: page.symbol, title: page.title, selected: shows(page), style: style) {
                    workbench.sidebar.pick("page:" + page.rawValue)
                }
                .tip(page.shortcutLabel.map { "\(page.title) (\($0))" } ?? page.title)
            }
            ForEach(workbench.webSidebarDestinations.pinned, id: \.self) { page in
                CustomNavRow(symbol: page.symbol, title: page.title, mark: AnyView(
                    Image(icon: "arrow.up.right.square").font(.riffet(size: S(style.text.label))).foregroundStyle(palette.fg4)
                ), style: style) {
                    WebHandoff.open(page.webPage, in: workbench)
                }
            }
            CustomNavRow(symbol: "ellipsis", title: String(localized: "更多"), selected: destinations.more.contains(where: shows), anchor: moreAnchor, style: style) {
                workbench.popUpSidebarMore(moreAnchor, openSettings: openSettings)
            }
        }
        .padding(.horizontal, Space.sm)
        .padding(.bottom, Space.sm)
    }

    private var inlineFilterVisible: Bool {
        workbench.sidebar.inlineFilterOpen || !workbench.sidebar.inlineQuery.isEmpty
    }

    private var isComposing: Bool {
        (NSApp.keyWindow?.firstResponder as? NSTextView)?.hasMarkedText() == true
    }

    private func toggleInlineFilter() {
        if inlineFilterVisible {
            workbench.sidebar.inlineQuery = ""
            workbench.sidebar.inlineFilterOpen = false
            inlineFilterFocused = false
        } else {
            workbench.sidebar.inlineFilterOpen = true
            DispatchQueue.main.async { inlineFilterFocused = true }
        }
    }

    private func handleInlineFilterEscape() {
        guard !isComposing else { return }
        if !workbench.sidebar.inlineQuery.isEmpty {
            workbench.sidebar.inlineQuery = ""
        } else {
            workbench.sidebar.inlineFilterOpen = false
            inlineFilterFocused = false
        }
    }

    /// Archive, unread, active, layout and tag filters, at a fixed place whatever the list holds.
    private var filterButton: some View {
        SidebarFilterButton(active: workbench.sidebar.hasActiveFilters) {
            SidebarFilterMenu.make(workbench: workbench) {
                SidebarProjects.add(workbench: workbench, browsing: $browsing, error: $addError)
            }
        }
    }

    // MARK: List

    private func list(_ style: StyleSpec, tree: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        TeamSidebarGroup(workbench: workbench, style: style) { session in
                            sessionRow(session, showProject: false, style: style, title: nil, quiet: true)
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            CustomSectionTitle(title: tree ? String(localized: "项目") : String(localized: "会话"), style: style, buttonsOnHover: false) {
                                listButtons(tree: tree)
                            }
                            inlineFilterField(style, tree: tree)
                            activeFilterChips(style)
                        }
                        .padding(.horizontal, Space.sm)
                        LazyVStack(alignment: .leading, spacing: 0) {
                            if tree { projectRows(style) } else { bucketRows(style) }
                            contentSearchLink(style)
                        }
                        .padding(.horizontal, Space.sm)
                        .padding(.bottom, Space.lg)
                    }
                }
                .scrollIndicators(.automatic)
                // Rows pass under the fixed nav rows above instead of being cut at their edge.
                .scrollTopFade()
                // Focus by keyboard only: a click on a row or a header leaves the composer its focus.
                .focusable(interactions: .activate)
                .focusEffectDisabled()
                .onKeyPress(.upArrow) { move(-1, proxy: proxy); return .handled }
                .onKeyPress(.downArrow) { move(1, proxy: proxy); return .handled }
                .onKeyPress(.return) {
                    NotificationCenter.default.post(name: .riffetFocusComposer, object: workbench)
                    return .handled
                }
                .onKeyPress(KeyEquivalent("/"), phases: .down) { press in
                    guard !inlineFilterFocused,
                          press.modifiers.intersection([.command, .control, .option]).isEmpty,
                          !(NSApp.keyWindow?.firstResponder is NSTextView) else {
                        return .ignored
                    }
                    workbench.sidebar.inlineFilterOpen = true
                    DispatchQueue.main.async { inlineFilterFocused = true }
                    return .handled
                }
                .onDeleteCommand {
                    // The row's menu (or the archived rows) brings it back.
                    guard !inlineFilterFocused, !(NSApp.keyWindow?.firstResponder is NSTextView) else { return }
                    if !workbench.showingHome, let session = workbench.selected, session.archivedAt == nil {
                        Task { await workbench.update(session, archived: true) }
                    }
                }
            }
        }
        .onChange(of: workbench.sidebar.inlineFilterOpen) { _, open in
            if open {
                DispatchQueue.main.async { inlineFilterFocused = true }
            } else if workbench.sidebar.inlineQuery.isEmpty {
                inlineFilterFocused = false
            }
        }
    }

    @ViewBuilder private func inlineFilterField(_ style: StyleSpec, tree: Bool) -> some View {
        if inlineFilterVisible {
            HStack(spacing: Space.xs) {
                Image(icon: "magnifyingglass")
                    .font(.riffet(size: S(style.text.label)))
                    .foregroundStyle(palette.fg4)
                TextField(
                    tree ? String(localized: "筛选项目或会话…") : String(localized: "筛选会话或项目…"),
                    text: Bindable(workbench.sidebar).inlineQuery
                )
                .textFieldStyle(.plain)
                .font(.riffet(size: S(style.text.secondary)))
                .foregroundStyle(palette.fg)
                .focused($inlineFilterFocused)
                .onExitCommand { handleInlineFilterEscape() }
                if !workbench.sidebar.inlineQuery.isEmpty {
                    Button {
                        workbench.sidebar.inlineQuery = ""
                        inlineFilterFocused = true
                    } label: {
                        Image(icon: "xmark")
                            .font(.riffet(size: S(style.text.label - 2), weight: .medium))
                    }
                    .buttonStyle(IconButtonStyle(size: 18))
                    .tip("清除搜索")
                    .accessibilityLabel("清除搜索")
                }
            }
            .padding(.horizontal, Space.sm)
            .frame(height: style.layout.sidebarRow)
            .background(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .fill(palette.bgElevated)
            )
            .overlay(
                RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                    .strokeBorder(inlineFilterFocused ? palette.accent : palette.line, lineWidth: 1)
            )
            .padding(.horizontal, Space.xs)
            .padding(.top, Space.xxs)
            .padding(.bottom, Space.xs)
            .onAppear {
                if workbench.sidebar.inlineFilterOpen {
                    DispatchQueue.main.async { inlineFilterFocused = true }
                }
            }
        }
    }

    @ViewBuilder private func activeFilterChips(_ style: StyleSpec) -> some View {
        if workbench.sidebar.hasActiveFilters {
            FlowLayout(spacing: Space.xs) {
                if workbench.sidebar.serverFiltered {
                    let filter = workbench.sidebar.serverFilter
                    let symbol = filter == "all" ? "link" : filter == "local" ? "laptopcomputer" : "server.rack"
                    let peer = workbench.sidebar.peerServers.first(where: { $0.id == filter })
                    let peerOffline = peer.map { !$0.online || workbench.linkedStatus[$0.id] == .offline } ?? false
                    let title: String = {
                        if filter == "all" { return String(localized: "全部服务器") }
                        if filter == "local" { return String(localized: "仅本机") }
                        return peer?.name ?? filter
                    }()
                    filterChip(symbol: symbol, title: title, warning: peerOffline, clearHelp: String(localized: "恢复默认服务器范围"), style: style) {
                        workbench.sidebar.serverFilter = "relevant"
                    }
                }
                if workbench.sidebar.activeOnly {
                    filterChip(title: String(localized: "仅进行中"), clearHelp: String(localized: "取消仅进行中筛选"), style: style) {
                        workbench.sidebar.activeOnly = false
                    }
                }
                if workbench.sidebar.unreadOnly {
                    filterChip(title: String(localized: "只看未读"), clearHelp: String(localized: "取消只看未读筛选"), style: style) {
                        workbench.sidebar.unreadOnly = false
                    }
                }
                if workbench.sidebar.showArchived {
                    filterChip(title: String(localized: "已归档"), clearHelp: String(localized: "隐藏已归档"), style: style) {
                        workbench.sidebar.showArchived = false
                    }
                }
                if !workbench.sidebar.tag.isEmpty {
                    filterChip(symbol: "tag", title: workbench.sidebar.tag, clearHelp: String(localized: "清除筛选"), style: style) {
                        workbench.sidebar.tag = ""
                    }
                }
            }
            .padding(.horizontal, Space.xs)
            .padding(.vertical, Space.xs)
        }
    }

    private func filterChip(symbol: String? = nil, title: String, warning: Bool = false, clearHelp: String, style: StyleSpec, clear: @escaping () -> Void) -> some View {
        HStack(spacing: Space.xs) {
            if let symbol {
                Image(icon: symbol).font(.riffet(size: S(style.text.label - 2)))
            }
            Text(title)
                .font(.riffet(size: S(style.text.label)))
                .lineLimit(1)
            Button(action: clear) {
                Image(icon: "xmark").font(.riffet(size: S(style.text.label - 4), weight: .medium))
            }
            .buttonStyle(.plain)
            .tip(clearHelp)
            .accessibilityLabel(clearHelp)
        }
        .foregroundStyle(warning ? palette.warning : palette.accent)
        .padding(.horizontal, Space.sm)
        .frame(height: 22)
        .background(warning ? palette.warning.opacity(0.14) : palette.accentSoft, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
    }

    @ViewBuilder private func contentSearchLink(_ style: StyleSpec) -> some View {
        let needle = workbench.sidebar.inlineNeedle
        if !needle.isEmpty {
            CustomLinkRow(symbol: "magnifyingglass", title: String(localized: "在消息内容中搜索「\(needle)」"), style: style) {
                workbench.sidebar.openContentSearch(needle)
            }
            .padding(.top, Space.xs)
        }
    }

    private func emptyMessage(tree: Bool) -> String {
        let sidebar = workbench.sidebar
        if !sidebar.inlineNeedle.isEmpty || !sidebar.tag.isEmpty || sidebar.serverFiltered || sidebar.showArchived || (sidebar.unreadOnly && sidebar.activeOnly) {
            return String(localized: "没有匹配的结果")
        }
        if sidebar.unreadOnly { return String(localized: "没有未读会话") }
        if sidebar.activeOnly { return String(localized: "没有进行中的会话") }
        return tree ? String(localized: "还没有项目") : String(localized: "还没有会话")
    }

    // MARK: Project tree

    @ViewBuilder private func projectRows(_ style: StyleSpec) -> some View {
        if workbench.sidebar.groups.isEmpty {
            VStack(spacing: Space.sm) {
                Text(emptyMessage(tree: true))
                    .font(.riffet(size: S(style.text.secondary))).foregroundStyle(palette.fg3)
                if workbench.sidebar.inlineNeedle.isEmpty && !workbench.sidebar.hasActiveFilters {
                    Button { SidebarProjects.add(workbench: workbench, browsing: $browsing, error: $addError) } label: { Label("添加项目", icon: "folder.badge.plus") }.buttonStyle(SolidButtonStyle(kind: .secondary))
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, Space.xl)
        }
        ForEach(projectLines(style)) { entry in line(entry, style: style) }
    }

    private func projectSummary(for group: ProjectGroup) -> ProjectRowSummary {
        var waiting = 0
        var running = 0
        var unread = 0
        let selectedId = !workbench.showingHome && workbench.page == nil && workbench.attemptGroupSelection == nil
            ? workbench.selected?.id
            : nil
        for session in group.sessions {
            if session.state == .waiting {
                waiting += 1
            } else if SessionStatePill.running(session.state) {
                running += 1
            }
            if session.id != selectedId, UnreadStore.shared.isUnread(session) {
                unread += 1
            }
        }
        return ProjectRowSummary(waitingCount: waiting, runningCount: running, unreadCount: unread)
    }

    private func projectLines(_ style: StyleSpec) -> [SidebarLine] {
        let hidden = Set(collapsed.split(separator: ",").map(String.init))
        var lines: [SidebarLine] = []
        for group in workbench.sidebar.groups {
            let open = workbench.sidebar.isExpanded(group, collapsedIds: hidden)
            let summary = open ? ProjectRowSummary() : projectSummary(for: group)
            lines.append(.project(group, open: open, summary: summary))
            guard open else { continue }
            let slice = workbench.sidebar.slice(for: group)
            lines += slice.sessions.map { .session($0, showProject: false) }
            if slice.hiddenCount > 0 { lines.append(.expand(group, hidden: slice.hiddenCount)) }
            else if slice.canCollapse { lines.append(.collapse(group)) }
            if group.sessions.isEmpty { lines.append(.empty(group)) }
        }
        return lines
    }

    /// The list header's inline-filter, filter-menu and (in project layout) add-project buttons.
    private func listButtons(tree: Bool) -> some View {
        HStack(spacing: Space.xxs) {
            Button(action: toggleInlineFilter) {
                Image(icon: "magnifyingglass")
            }
            .buttonStyle(IconButtonStyle(size: 24, active: inlineFilterVisible))
            .tip("筛选列表")
            .accessibilityLabel("筛选列表")
            filterButton
            if tree {
                Button { SidebarProjects.add(workbench: workbench, browsing: $browsing, error: $addError) } label: { Image(icon: "folder.badge.plus") }
                    .buttonStyle(IconButtonStyle(size: 24))
                    .tip("添加项目")
                    .accessibilityLabel("添加项目")
            }
        }
    }

    // MARK: Time buckets

    /// The time layout: every conversation under pure band labels (置顶, 进行中, 今天…).
    @ViewBuilder private func bucketRows(_ style: StyleSpec) -> some View {
        let buckets = workbench.sidebar.buckets
        if buckets.isEmpty {
            Text(emptyMessage(tree: false))
                .font(.riffet(size: S(style.text.secondary))).foregroundStyle(palette.fg3)
                .frame(maxWidth: .infinity)
                .padding(.vertical, Space.xl)
        }
        ForEach(bucketLines(buckets)) { entry in line(entry, style: style) }
    }

    private func bucketLines(_ buckets: [TimeBucket]) -> [SidebarLine] {
        var lines: [SidebarLine] = []
        for (index, bucket) in buckets.enumerated() where !bucket.sessions.isEmpty {
            lines.append(.label(bucket.label, first: index == 0))
            lines += bucket.sessions.map { .session($0, showProject: true) }
        }
        return lines
    }

    /// The list's rows, one flat `ForEach` for every label and project. Nested ones lost updates: in a
    /// lazy stack, an `.equatable()` row that moved from one inner `ForEach` to another kept drawing
    /// what it showed before, so the conversations picked earlier stayed selected.
    @ViewBuilder private func line(_ line: SidebarLine, style: StyleSpec) -> some View {
        switch line {
        case let .label(title, first):
            CustomSectionTitle(title: title, style: style, topPadding: first ? Space.xs : Space.md) { EmptyView() }
        case let .project(group, open, summary):
            CustomProjectRow(
                workbench: workbench, project: group.project, favorites: favorites, expanded: open, summary: summary, style: style,
                toggle: {
                    if group.forceOpen {
                        if !workbench.sidebar.filterCollapsed.insert(group.project.id).inserted {
                            workbench.sidebar.filterCollapsed.remove(group.project.id)
                        }
                    } else {
                        collapsed = toggleCollapsed(raw: collapsed, id: group.project.id)
                    }
                }
            )
            .padding(.top, style.layout.sidebarGap)
        case let .expand(group, hidden):
            CustomLinkRow(symbol: "ellipsis", title: String(localized: "展开其余 \(hidden) 个会话"), style: style) {
                workbench.sidebar.expandedProjects.insert(group.project.id)
            }
        case let .collapse(group):
            CustomLinkRow(symbol: "chevron.up", title: String(localized: "收起历史会话"), style: style) {
                workbench.sidebar.expandedProjects.remove(group.project.id)
            }
        case .empty:
            Text("暂无会话").font(.riffet(size: S(style.text.secondary))).foregroundStyle(palette.fg4)
                .padding(.leading, Space.sm + 16 + Space.sm)
                .frame(height: style.layout.sidebarRow)
        case let .session(session, showProject):
            // In project layout (`!showProject`), the parent project row already labels its server.
            sessionRow(session, showProject: showProject, showServerBadge: showProject, style: style)
        }
    }

    // MARK: Rows

    private func originProject(for project: Project?) -> Project? {
        var current = project
        var visited: Set<String> = []
        while let proj = current, let originId = proj.worktree?.originProjectId, visited.insert(proj.id).inserted {
            guard let origin = workbench.project(originId) else { break }
            current = origin
        }
        return current
    }

    private func sessionRow(_ session: Session, showProject: Bool, showServerBadge: Bool = true, style: StyleSpec, title: String? = nil, quiet: Bool = false) -> some View {
        let project = workbench.project(session.projectId)
        let displayProject = originProject(for: project)
        let projectName: String? = showProject
            ? displayProject.map { $0.isTaskWorkspace ? String(localized: "未关联项目") : $0.name }
            : nil
        let now = Int64(workbench.minute.timeIntervalSince1970 * 1000)
        let serverBadge = workbench.sidebar.serverBadges[session.id]
        // Hide the row mark when the list is already scoped to this exact peer or nested under its project header.
        let rowServerBadge: ServerBadgeInfo? = showServerBadge && serverBadge?.id != workbench.sidebar.serverFilter
            ? serverBadge
            : nil
        return CustomSessionRow(
            session: session,
            title: title,
            quiet: quiet,
            info: { sessionHoverInfo(session: session, project: displayProject?.name, server: serverBadge, models: workbench.catalogs.cached(for: session)?.models ?? [], now: now) },
            selected: workbench.sidebarRowSelected(session),
            taskStatus: session.workItemId.flatMap { workbench.sidebar.taskStatuses[$0] },
            projectName: projectName,
            serverBadge: rowServerBadge,
            activity: relativeLabel(value: activityAt(session: session), now: now),
            style: style,
            menu: workbench.sidebarRowMenu(for: session, rename: { renameText = session.title; renaming = session }, editTags: { taggingSession = session }),
            hover: { hovering in workbench.hover(sessionId: session.id, entered: hovering) },
            open: { workbench.sidebar.pick(session.id) }
        )
        .equatable()
        .id(session.id)
    }

    // MARK: Keyboard

    private func move(_ delta: Int, proxy: ScrollViewProxy) {
        let order = workbench.sidebar.visibleOrder
        guard !order.isEmpty else { return }
        let current = workbench.sidebar.picked ?? (workbench.page == nil && !workbench.showingHome ? workbench.selected?.id : nil)
        let next: Int
        if let index = order.firstIndex(where: { $0.id == current }) {
            next = min(max(index + delta, 0), order.count - 1)
        } else {
            next = delta > 0 ? 0 : order.count - 1
        }
        let id = order[next].id
        workbench.sidebar.pick(id)
        proxy.scrollTo(id)
    }
}

extension CustomSidebar: Equatable {
    /// Everything it shows comes from the workbench it observes and its own state.
    nonisolated static func == (lhs: CustomSidebar, rhs: CustomSidebar) -> Bool { lhs.workbench === rhs.workbench }
}

/// The header's toggle, a pin while the sidebar peeks. It reads the peeking state itself: read in
/// `CustomSidebar`, every open or close re-evaluated the whole list in the animation's first frame.
private struct SidebarToggleButton: View {
    let workbench: Workbench
    @Environment(\.customSidebarPeeking) private var peeking

    var body: some View {
        Button { NotificationCenter.default.post(name: .riffetToggleSidebar, object: workbench) } label: {
            Image(icon: peeking ? "pin" : "sidebar.left")
        }
        .buttonStyle(IconButtonStyle())
        .tip(peeking ? "固定侧边栏" : "收起/展开侧栏")
        .accessibilityLabel(peeking ? LocalizedStringKey("固定侧边栏") : LocalizedStringKey("收起/展开侧栏"))
    }
}

/// The filter button in the list header; highlights with accent tint and dot while any filter is active.
private struct SidebarFilterButton: View {
    let active: Bool
    let menu: () -> NSMenu
    @Environment(\.palette) private var palette
    @Environment(\.appearsActive) private var appearsActive
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var anchor = MenuAnchor()
    @State private var hovering = false

    var body: some View {
        let style = DisplayPreferences.shared.style
        Button { anchor.popUp(menu()) } label: {
            ZStack(alignment: .topTrailing) {
                Image(icon: "line.3.horizontal.decrease")
                    .font(.riffet(size: S(style.text.body), weight: .regular))
                    .foregroundStyle(foreground)
                    .frame(width: 24, height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: Radius.control, style: .continuous)
                            .fill(background)
                    )
                if active {
                    Circle()
                        .fill(appearsActive ? palette.accent : palette.fg3)
                        .frame(width: 5, height: 5)
                        .padding(.top, Space.xxs)
                        .padding(.trailing, Space.xxs)
                }
            }
        }
        .buttonStyle(.plain)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .animation(reduceMotion ? nil : Motion.fast, value: hovering)
        .background(MenuAnchorView(anchor: anchor))
        .tip("显示与筛选")
        .accessibilityLabel("显示与筛选")
    }

    private var foreground: Color {
        if active { return appearsActive ? palette.accent : palette.fg3 }
        if !appearsActive { return hovering ? palette.fg3 : palette.fg4 }
        return hovering ? palette.fg : palette.fg3
    }

    private var background: Color {
        if active { return appearsActive ? palette.accentSoft : palette.bgHover }
        return hovering ? palette.bgHover : .clear
    }
}

/// A line of the drawn sidebar's list (`CustomSidebar.line`).
private enum SidebarLine: Identifiable {
    case label(String, first: Bool)
    case project(ProjectGroup, open: Bool, summary: ProjectRowSummary)
    case expand(ProjectGroup, hidden: Int)
    case collapse(ProjectGroup)
    case empty(ProjectGroup)
    case session(Session, showProject: Bool)

    var id: String {
        switch self {
        case let .label(title, _): "label:" + title
        case let .project(group, _, _): "project:" + group.project.id
        case let .expand(group, _): "expand:" + group.project.id
        case let .collapse(group): "collapse:" + group.project.id
        case let .empty(group): "empty:" + group.project.id
        case let .session(session, _): session.id
        }
    }
}
