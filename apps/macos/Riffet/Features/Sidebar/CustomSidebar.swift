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
    @State private var renamingProject: Project?
    @State private var projectRenameText = ""
    @State private var taggingProject: Project?
    @State private var deletingProject: Project?
    @State private var projectError: String?
    @State private var browsing = false
    @State private var addError: String?
    @State private var favorites = FolderFavoritesModel()
    @State private var moreAnchor = MenuAnchor()
    @State private var filterFocus = InlineFilterFocusBox()
    @Environment(\.openSettings) private var openSettings

    init(workbench: Workbench) { self.workbench = workbench }

    var body: some View {
        let style = DisplayPreferences.shared.style
        let tree = workbench.sidebar.layout == "PROJECT"
        VStack(spacing: 0) {
            treeHeader(style)
            treeActions(style)
            // The team, the list's header and the list scroll as one in a recycling AppKit NSTableView.
            list(style, tree: tree)
            CustomSidebarFooter(workbench: workbench)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // Opening a project at a favorite stamps it on the server; the list moves with the projects.
        .task(id: workbench.projects.map(\.id)) { await favorites.load(workbench.host.api) }
        .sidebarDialogs(
            workbench: workbench, renaming: $renaming, renameText: $renameText,
            tagging: $taggingSession, browsing: $browsing, addError: $addError
        )
        .promptSheet(
            "重命名项目",
            isPresented: Binding(get: { renamingProject != nil }, set: { if !$0 { renamingProject = nil } }),
            text: $projectRenameText,
            placeholder: "名称",
            action: SheetAction("保存") {
                if let project = renamingProject {
                    let value = projectRenameText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !value.isEmpty, value != project.name {
                        Task { projectError = await workbench.updateProject(project, name: value) }
                    }
                }
                renamingProject = nil
            }
        )
        .confirmSheet(
            Text("从 Riffet 移除「\(deletingProject?.name ?? "")」？"),
            isPresented: Binding(get: { deletingProject != nil }, set: { if !$0 { deletingProject = nil } }),
            message: Text("只会从 Riffet 中移除这个项目和它的会话记录，磁盘上的目录与文件不会被删除。"),
            action: SheetAction("删除项目", kind: .danger) {
                if let project = deletingProject {
                    Task { projectError = await workbench.deleteProject(project) }
                }
                deletingProject = nil
            }
        )
        .sheet(isPresented: Binding(get: { taggingProject != nil }, set: { if !$0 { taggingProject = nil } })) {
            if let project = taggingProject {
                TagEditor(
                    title: String(localized: "编辑项目标签"),
                    tags: project.tags ?? [],
                    suggestions: Array(Set(workbench.projectList.flatMap { $0.tags ?? [] })).sorted()
                ) { tags in
                    Task { projectError = await workbench.updateProject(project, tags: tags) }
                }
            }
        }
        .noticeSheet("操作失败", message: $projectError)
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
            filterFocus.isFocused = false
        } else {
            workbench.sidebar.inlineFilterOpen = true
            filterFocus.requestFocus()
        }
    }

    private func handleInlineFilterEscape() {
        guard !isComposing else { return }
        if !workbench.sidebar.inlineQuery.isEmpty {
            workbench.sidebar.inlineQuery = ""
        } else {
            workbench.sidebar.inlineFilterOpen = false
            filterFocus.isFocused = false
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

    private var tableActions: SidebarTableActions {
        SidebarTableActions(
            renameSession: { session in renameText = session.title; renaming = session },
            editSessionTags: { session in taggingSession = session },
            renameProject: { project in projectRenameText = project.name; renamingProject = project },
            editProjectTags: { project in taggingProject = project },
            deleteProject: { project in deletingProject = project },
            addProject: { SidebarProjects.add(workbench: workbench, browsing: $browsing, error: $addError) },
            reportProjectError: { err in projectError = err },
            toggleProjectCollapsed: { group in
                if group.forceOpen {
                    if !workbench.sidebar.filterCollapsed.insert(group.project.id).inserted {
                        workbench.sidebar.filterCollapsed.remove(group.project.id)
                    }
                } else {
                    collapsed = toggleCollapsed(raw: collapsed, id: group.project.id)
                }
            },
            openInlineFilter: {
                workbench.sidebar.inlineFilterOpen = true
                filterFocus.requestFocus()
            },
            isInlineFilterFocused: { filterFocus.isFocused },
            collapsedRaw: { collapsed }
        )
    }

    private func topSection(_ style: StyleSpec, tree: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            TeamSidebarGroup(workbench: workbench, style: style) { session in
                sessionRow(session, showProject: false, style: style, title: nil, quiet: true)
            }
            VStack(alignment: .leading, spacing: 0) {
                CustomSectionTitle(title: tree ? String(localized: "项目") : String(localized: "会话"), style: style, buttonsOnHover: false) {
                    listButtons(tree: tree)
                }
                if inlineFilterVisible {
                    SidebarInlineFilterField(
                        sidebar: workbench.sidebar,
                        style: style,
                        tree: tree,
                        focusBox: filterFocus,
                        onEscape: handleInlineFilterEscape
                    )
                }
                activeFilterChips(style)
            }
            .padding(.horizontal, Space.sm)
        }
    }

    private func list(_ style: StyleSpec, tree: Bool) -> some View {
        SidebarTableHost(
            workbench: workbench,
            favorites: favorites,
            collapsed: collapsed,
            actions: tableActions,
            topSection: topSection(style, tree: tree)
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onChange(of: workbench.sidebar.inlineFilterOpen) { _, open in
            if open {
                filterFocus.requestFocus()
            } else if workbench.sidebar.inlineQuery.isEmpty {
                filterFocus.isFocused = false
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

    // MARK: Rows

    private func sessionRow(_ session: Session, showProject: Bool, style: StyleSpec, title: String? = nil, quiet: Bool = false) -> some View {
        SidebarSessionRow(
            workbench: workbench,
            session: session,
            showProject: showProject,
            style: style,
            title: title,
            quiet: quiet,
            onRename: { renameText = session.title; renaming = session },
            onEditTags: { taggingSession = session }
        )
        .id(session.id)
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

/// Bridges programmatic focus requests into `SidebarInlineFilterField` across the AppKit table's
/// `NSHostingView` boundary, where an outer `@FocusState` binding cannot drive focus directly.
@MainActor
@Observable
private final class InlineFilterFocusBox {
    var isFocused = false
    var focusToken = 0

    func requestFocus() {
        focusToken += 1
    }
}

private struct SidebarInlineFilterField: View {
    let sidebar: WorkbenchSidebar
    let style: StyleSpec
    let tree: Bool
    let focusBox: InlineFilterFocusBox
    let onEscape: () -> Void
    @Environment(\.palette) private var palette
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: Space.xs) {
            Image(icon: "magnifyingglass")
                .font(.riffet(size: S(style.text.label)))
                .foregroundStyle(palette.fg4)
            TextField(
                tree ? String(localized: "筛选项目或会话…") : String(localized: "筛选会话或项目…"),
                text: Bindable(sidebar).inlineQuery
            )
            .textFieldStyle(.plain)
            .font(.riffet(size: S(style.text.secondary)))
            .foregroundStyle(palette.fg)
            .focused($focused)
            .onExitCommand(perform: onEscape)
            if !sidebar.inlineQuery.isEmpty {
                Button {
                    sidebar.inlineQuery = ""
                    focused = true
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
                .strokeBorder(focused ? palette.accent : palette.line, lineWidth: 1)
        )
        .padding(.horizontal, Space.xs)
        .padding(.top, Space.xxs)
        .padding(.bottom, Space.xs)
        .onAppear {
            if sidebar.inlineFilterOpen {
                DispatchQueue.main.async { focused = true }
            }
        }
        .onChange(of: focusBox.focusToken) { _, _ in
            DispatchQueue.main.async { focused = true }
        }
        .onChange(of: focused) { _, value in
            if focusBox.isFocused != value { focusBox.isFocused = value }
        }
    }
}
