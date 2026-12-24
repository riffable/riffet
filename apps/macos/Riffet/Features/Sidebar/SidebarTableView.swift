import AppKit
import QuartzCore
import SwiftUI
import RiffetKit

/// Row entries displayed by `SidebarTableController`'s recycling `NSTableView`.
enum SidebarTableRow {
    case topSection
    case label(title: String, first: Bool)
    case project(group: ProjectGroup, open: Bool, summary: ProjectRowSummary)
    case session(session: Session, showProject: Bool)
    case expand(group: ProjectGroup, hidden: Int)
    case collapse(group: ProjectGroup)
    case emptyProject(group: ProjectGroup)
    case emptyList(message: String, canAddProject: Bool)
    case contentSearch(needle: String)
}

/// Dialog callbacks owned by `CustomSidebar`, invoked from native AppKit context menus and buttons.
@MainActor
struct SidebarTableActions {
    let renameSession: (Session) -> Void
    let editSessionTags: (Session) -> Void
    let renameProject: (Project) -> Void
    let editProjectTags: (Project) -> Void
    let deleteProject: (Project) -> Void
    let addProject: () -> Void
    let reportProjectError: (String) -> Void
    let toggleProjectCollapsed: (ProjectGroup) -> Void
    let openInlineFilter: () -> Void
    let isInlineFilterFocused: () -> Bool
    let collapsedRaw: () -> String
}

/// Bridges `SidebarTableController` (a recycling AppKit `NSTableView`) into `CustomSidebar`.
struct SidebarTableHost<TopSection: View>: NSViewControllerRepresentable {
    let workbench: Workbench
    let favorites: FolderFavoritesModel
    let collapsed: String
    let actions: SidebarTableActions
    let topSection: TopSection

    func makeNSViewController(context: Context) -> SidebarTableController<TopSection> {
        SidebarTableController(workbench: workbench, favorites: favorites, actions: actions, topSection: topSection)
    }

    func updateNSViewController(_ controller: SidebarTableController<TopSection>, context: Context) {
        controller.update(favorites: favorites, collapsed: collapsed, actions: actions, topSection: topSection)
    }
}

/// Single-tracking-area `NSTableView` that builds native `NSMenu` on right-click and handles
/// sidebar keyboard navigation (`↑` / `↓` / `Return` / `/` / `Delete`).
@MainActor
private final class SidebarTable: NSTableView {
    var onHoverMove: ((NSPoint) -> Void)?
    var onHoverExit: (() -> Void)?
    var onRowClick: ((Int) -> Void)?
    var onContextMenu: ((Int) -> NSMenu?)?
    var onKeyEvent: ((NSEvent) -> Bool)?

    private var tracker: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracker { removeTrackingArea(tracker) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.activeInKeyWindow, .inVisibleRect, .mouseMoved, .mouseEnteredAndExited],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        tracker = area
    }

    override func mouseMoved(with event: NSEvent) {
        onHoverMove?(event.locationInWindow)
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverMove?(event.locationInWindow)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverExit?()
    }

    override func mouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        let row = self.row(at: local)
        // Row 0 is the SwiftUI top section (team + filter bar); let it receive normal clicks/focus.
        if row == 0 {
            super.mouseDown(with: event)
            return
        }
        // Let buttons inside cells (project `+`, empty-list `添加项目`) handle their own clicks.
        if let hit = hitTest(local), hit is NSButton {
            super.mouseDown(with: event)
            return
        }
        if row > 0 {
            onRowClick?(row)
        }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let local = convert(event.locationInWindow, from: nil)
        let row = self.row(at: local)
        guard row > 0 else { return nil }
        return onContextMenu?(row)
    }

    override func keyDown(with event: NSEvent) {
        if onKeyEvent?(event) == true { return }
        super.keyDown(with: event)
    }
}

/// Top section cell (row 0) hosting `TeamSidebarGroup`, the section header, inline filter field,
/// and active filter chips, reporting height changes back to the table.
@MainActor
private final class SidebarTopHostingCell<Content: View>: NSTableCellView {
    static var identifier: NSUserInterfaceItemIdentifier { NSUserInterfaceItemIdentifier("sidebar.top") }

    private let host: NSHostingView<AnyView>
    var onHeightChange: ((CGFloat) -> Void)?

    override init(frame frameRect: NSRect) {
        host = NSHostingView(rootView: AnyView(EmptyView()))
        host.sizingOptions = []
        super.init(frame: frameRect)
        clipsToBounds = true
        host.autoresizingMask = [.width, .height]
        host.frame = bounds
        addSubview(host)
    }

    required init?(coder: NSCoder) { fatalError() }

    func setContent(_ content: Content, palette: Palette) {
        let wrapped = AnyView(
            content
                .environment(\.palette, palette)
                // Measure at the column width, independent of the old row height. While AppKit
                // applies that measurement, keep the team header at the top of its old bounds.
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { ceil($0.size.height) } action: { [weak self] height in
                    if height > 0 { self?.onHeightChange?(height) }
                }
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .topLeading)
        )
        host.rootView = wrapped
    }
}

/// Flipped root view so `topFadeMask` lives in a stationary top-down coordinate space that does
/// not shift when `scrollView.contentView.bounds.origin.y` moves during scrolling.
@MainActor
private final class SidebarRootView: NSView {
    override var isFlipped: Bool { true }
}

/// AppKit controller owning the sidebar's recycling `NSTableView`, single hover tracker, native
/// context menus, viewport top fade, and fine-grained observation trackers.
@MainActor
final class SidebarTableController<TopSection: View>: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    private let workbench: Workbench
    private var favorites: FolderFavoritesModel
    private var collapsedRaw: String
    private var actions: SidebarTableActions
    private var topSection: TopSection

    private let scrollView = NSScrollView()
    private let table = SidebarTable()
    private let topFadeMask = CAGradientLayer()
    private var topSectionHeight: CGFloat = 44
    private var topCell: SidebarTopHostingCell<TopSection>?

    private var rows: [SidebarTableRow] = [.topSection]
    private var sessionRowById: [String: Int] = [:]
    private var hoveredRow: Int?
    private var hoveredSessionId: String?
    private weak var hoveredAnchor: NSView?
    private var preloadedSessionId: String?
    private var scrolled = false
    private var appearsActive = true

    private var palette: Palette = ThemeStore.shared.palette
    private var style: StyleSpec = DisplayPreferences.shared.style
    private var styleSignature = ""

    private var observers: [NSObjectProtocol] = []
    private var windowObservers: [NSObjectProtocol] = []
    private var observationsStarted = false
    private var trackingAlive = true

    /// Diagnostic hook for tests/benchmarks to confirm cell recycling count.
    private(set) var materializedRows = 0

    init(workbench: Workbench, favorites: FolderFavoritesModel, actions: SidebarTableActions, topSection: TopSection) {
        self.workbench = workbench
        self.favorites = favorites
        self.collapsedRaw = actions.collapsedRaw()
        self.actions = actions
        self.topSection = topSection
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit {
        trackingAlive = false
        observers.forEach(NotificationCenter.default.removeObserver)
        windowObservers.forEach(NotificationCenter.default.removeObserver)
    }

    func update(favorites: FolderFavoritesModel, collapsed: String, actions: SidebarTableActions, topSection: TopSection) {
        self.favorites = favorites
        self.actions = actions
        self.topSection = topSection
        topCell?.setContent(topSection, palette: palette)
        if collapsed != collapsedRaw {
            collapsedRaw = collapsed
            rebuildRows()
        }
    }

    override func loadView() {
        let root = SidebarRootView()
        root.wantsLayer = true

        let col = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("sidebar.col"))
        col.resizingMask = .autoresizingMask
        table.addTableColumn(col)
        table.headerView = nil
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.selectionHighlightStyle = .none
        table.usesAutomaticRowHeights = false
        table.style = .plain
        table.gridStyleMask = []
        table.allowsTypeSelect = false
        table.focusRingType = .none
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.dataSource = self
        table.delegate = self

        table.onHoverMove = { [weak self] point in self?.handleHoverMove(point) }
        table.onHoverExit = { [weak self] in self?.clearHover() }
        table.onRowClick = { [weak self] row in self?.handleClick(row) }
        table.onContextMenu = { [weak self] row in self?.buildContextMenu(for: row) }
        table.onKeyEvent = { [weak self] event in self?.handleKey(event) ?? false }

        scrollView.documentView = table
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.drawsBackground = false
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentInsets = NSEdgeInsets(top: 0, left: 0, bottom: Space.lg, right: 0)
        scrollView.frame = root.bounds
        scrollView.autoresizingMask = [.width, .height]
        scrollView.contentView.postsBoundsChangedNotifications = true
        scrollView.contentView.wantsLayer = true

        topFadeMask.startPoint = CGPoint(x: 0.5, y: 0)
        topFadeMask.endPoint = CGPoint(x: 0.5, y: 1)
        topFadeMask.colors = [NSColor.clear.cgColor, NSColor.black.cgColor, NSColor.black.cgColor]

        root.addSubview(scrollView)
        view = root

        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: NSView.boundsDidChangeNotification, object: scrollView.contentView, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleScroll() }
        })
        observers.append(center.addObserver(forName: NSScrollView.willStartLiveScrollNotification, object: scrollView, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.clearHover() }
        })
    }

    override func viewDidAppear() {
        super.viewDidAppear()
        updateAppearsActive()
        installWindowObservers()
        updateTopFadeMask()
        if !observationsStarted {
            observationsStarted = true
            observeList()
            observeSelection()
            observeClock()
            observeStyle()
        }
    }

    override func viewWillDisappear() {
        super.viewWillDisappear()
        clearHover()
        removeWindowObservers()
    }

    override func viewDidLayout() {
        super.viewDidLayout()
        updateTopFadeMask()
    }

    private func removeWindowObservers() {
        windowObservers.forEach(NotificationCenter.default.removeObserver)
        windowObservers.removeAll()
    }

    private func installWindowObservers() {
        removeWindowObservers()
        guard let window = view.window else { return }
        let center = NotificationCenter.default
        windowObservers.append(center.addObserver(forName: NSWindow.didBecomeKeyNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateAppearsActive() }
        })
        windowObservers.append(center.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateAppearsActive() }
        })
    }

    private func updateAppearsActive() {
        let active = view.window?.isKeyWindow ?? NSApp.isActive
        guard active != appearsActive else { return }
        appearsActive = active
        refreshVisibleSelection()
    }

    private func handleScroll() {
        let offset = scrollView.contentView.bounds.minY + scrollView.contentInsets.top
        let nowScrolled = offset > 1
        if nowScrolled != scrolled {
            scrolled = nowScrolled
            updateTopFadeMask()
        }
    }

    private func updateTopFadeMask() {
        let bounds = view.bounds
        guard scrolled, bounds.height > Space.md else {
            view.layer?.mask = nil
            return
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        topFadeMask.frame = bounds
        let flipped = view.layer?.isGeometryFlipped ?? false
        let stop = min(1, Float(Space.md / max(1, bounds.height)))
        if flipped {
            topFadeMask.startPoint = CGPoint(x: 0.5, y: 0)
            topFadeMask.endPoint = CGPoint(x: 0.5, y: 1)
            topFadeMask.colors = [NSColor.clear.cgColor, NSColor.black.cgColor, NSColor.black.cgColor]
            topFadeMask.locations = [0, stop as NSNumber, 1]
        } else {
            topFadeMask.startPoint = CGPoint(x: 0.5, y: 1)
            topFadeMask.endPoint = CGPoint(x: 0.5, y: 0)
            topFadeMask.colors = [NSColor.clear.cgColor, NSColor.black.cgColor, NSColor.black.cgColor]
            topFadeMask.locations = [0, stop as NSNumber, 1]
        }
        view.layer?.mask = topFadeMask
        CATransaction.commit()
    }

    // MARK: Fine-Grained Observation

    private func observeList() {
        guard trackingAlive else { return }
        withObservationTracking {
            let sidebar = workbench.sidebar
            _ = sidebar.layout
            _ = sidebar.buckets
            _ = sidebar.groups
            _ = sidebar.expandedProjects
            _ = sidebar.filterCollapsed
            _ = sidebar.inlineNeedle
            _ = sidebar.hasActiveFilters
            _ = sidebar.serverBadges
            _ = sidebar.taskStatuses
            _ = sidebar.originProjectNames
            _ = sidebar.originRawProjectNames
        } onChange: { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.observeList() } }
        }
        rebuildRows()
    }

    private func observeSelection() {
        guard trackingAlive else { return }
        withObservationTracking {
            _ = workbench.sidebar.picked
            _ = workbench.selected?.id
            _ = workbench.showingHome
            _ = workbench.page
            _ = workbench.attemptGroupSelection
            UnreadStore.shared.observeChanges()
        } onChange: { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.observeSelection() } }
        }
        refreshVisibleSelection()
    }

    private func observeClock() {
        guard trackingAlive else { return }
        let now = withObservationTracking {
            Int64(workbench.minute.timeIntervalSince1970 * 1000)
        } onChange: { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.observeClock() } }
        }
        table.enumerateAvailableRowViews { rowView, _ in
            (rowView.view(atColumn: 0) as? SidebarSessionCell)?.updateActivity(nowMillis: now)
        }
    }

    private func observeStyle() {
        guard trackingAlive else { return }
        let signature = withObservationTracking {
            let prefs = DisplayPreferences.shared
            return "\(ThemeStore.shared.entry.id)|\(ThemeStore.shared.revision)|\(prefs.textScale)|\(prefs.style.layout.sidebarRow)|\(prefs.style.text.sidebar)|\(IconPack.shared.effective)"
        } onChange: { [weak self] in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.observeStyle() } }
        }
        guard signature != styleSignature else { return }
        styleSignature = signature
        palette = ThemeStore.shared.palette
        style = DisplayPreferences.shared.style
        topCell?.setContent(topSection, palette: palette)
        table.reloadData()
    }

    // MARK: Row Construction

    private func emptyMessage(tree: Bool) -> String {
        let sidebar = workbench.sidebar
        if !sidebar.inlineNeedle.isEmpty || !sidebar.tag.isEmpty || sidebar.serverFiltered || sidebar.showArchived || (sidebar.unreadOnly && sidebar.activeOnly) {
            return String(localized: "没有匹配的结果")
        }
        if sidebar.unreadOnly { return String(localized: "没有未读会话") }
        if sidebar.activeOnly { return String(localized: "没有进行中的会话") }
        return tree ? String(localized: "还没有项目") : String(localized: "还没有会话")
    }

    private func projectSummary(for group: ProjectGroup) -> ProjectRowSummary {
        var waiting = 0, running = 0, unread = 0
        let selectedId = !workbench.showingHome && workbench.page == nil && workbench.attemptGroupSelection == nil
            ? workbench.selected?.id
            : nil
        for session in group.sessions {
            if session.state == .waiting { waiting += 1 }
            else if SessionStatePill.running(session.state) { running += 1 }
            if session.id != selectedId, UnreadStore.shared.isUnread(session) { unread += 1 }
        }
        return ProjectRowSummary(waitingCount: waiting, runningCount: running, unreadCount: unread)
    }

    private func rebuildRows() {
        let sidebar = workbench.sidebar
        let tree = sidebar.layout == "PROJECT"
        var next: [SidebarTableRow] = [.topSection]
        var indexMap: [String: Int] = [:]

        if tree {
            if sidebar.groups.isEmpty {
                let canAdd = sidebar.inlineNeedle.isEmpty && !sidebar.hasActiveFilters
                next.append(.emptyList(message: emptyMessage(tree: true), canAddProject: canAdd))
            } else {
                let hidden = Set(collapsedRaw.split(separator: ",").map(String.init))
                for group in sidebar.groups {
                    let open = sidebar.isExpanded(group, collapsedIds: hidden)
                    let summary = open ? ProjectRowSummary() : projectSummary(for: group)
                    next.append(.project(group: group, open: open, summary: summary))
                    guard open else { continue }
                    let slice = sidebar.slice(for: group)
                    for session in slice.sessions {
                        indexMap[nativeString(session.id)] = next.count
                        next.append(.session(session: session, showProject: false))
                    }
                    if slice.hiddenCount > 0 { next.append(.expand(group: group, hidden: slice.hiddenCount)) }
                    else if slice.canCollapse { next.append(.collapse(group: group)) }
                    if group.sessions.isEmpty { next.append(.emptyProject(group: group)) }
                }
            }
        } else {
            let buckets = sidebar.buckets
            if buckets.isEmpty {
                next.append(.emptyList(message: emptyMessage(tree: false), canAddProject: false))
            } else {
                for (index, bucket) in buckets.enumerated() where !bucket.sessions.isEmpty {
                    next.append(.label(title: bucket.label, first: index == 0))
                    for session in bucket.sessions {
                        indexMap[nativeString(session.id)] = next.count
                        next.append(.session(session: session, showProject: true))
                    }
                }
            }
        }

        let needle = sidebar.inlineNeedle
        if !needle.isEmpty {
            next.append(.contentSearch(needle: needle))
        }

        rows = next
        sessionRowById = indexMap
        if let hoveredRow {
            let stillSame: Bool = {
                guard rows.indices.contains(hoveredRow) else { return false }
                if let sid = hoveredSessionId {
                    if case let .session(s, _) = rows[hoveredRow] { return s.id == sid }
                    return false
                }
                return false
            }()
            if !stillSame { clearHover() }
        }
        table.reloadData()
        updateMaterializedCount()
    }

    private func refreshVisibleSelection() {
        table.enumerateAvailableRowViews { [weak self] rowView, row in
            guard let self, rows.indices.contains(row) else { return }
            if let cell = rowView.view(atColumn: 0) as? SidebarSessionCell,
               case let .session(session, _) = rows[row] {
                let selected = workbench.sidebarRowSelected(session)
                cell.setSelection(selected: selected, unread: !selected && UnreadStore.shared.isUnread(session), appearsActive: appearsActive)
            } else if let cell = rowView.view(atColumn: 0) as? SidebarProjectCell {
                cell.setAppearsActive(appearsActive)
            }
        }
    }

    private func updateMaterializedCount() {
        var count = 0
        table.enumerateAvailableRowViews { _, _ in count += 1 }
        materializedRows = count
    }

    // MARK: NSTableViewDataSource / Delegate

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
        guard rows.indices.contains(row) else { return style.layout.sidebarRow }
        switch rows[row] {
        case .topSection: return max(1, topSectionHeight)
        case let .label(_, first): return style.layout.sidebarRow + (first ? Space.xs : Space.md)
        case .project: return style.layout.sidebarRow + style.layout.sidebarGap
        case .session, .expand, .collapse, .emptyProject: return style.layout.sidebarRow
        case let .emptyList(_, canAdd): return Space.xl * 2 + (canAdd ? 64 : 24)
        case .contentSearch: return style.layout.sidebarRow + Space.xs
        }
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
        guard rows.indices.contains(row) else { return nil }
        switch rows[row] {
        case .topSection:
            // Row 0 is exclusively held by `topCell` (no reuse identifier so AppKit never pools it).
            let cell = topCell ?? SidebarTopHostingCell<TopSection>()
            cell.onHeightChange = { [weak self] height in
                guard let self, height != self.topSectionHeight else { return }
                self.topSectionHeight = height
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.topSectionHeight == height, self.table.numberOfRows > 0 else { return }
                    NSAnimationContext.runAnimationGroup { ctx in
                        ctx.duration = 0
                        ctx.allowsImplicitAnimation = false
                        self.table.noteHeightOfRows(withIndexesChanged: IndexSet(integer: 0))
                        self.table.layoutSubtreeIfNeeded()
                    }
                }
            }
            cell.setContent(topSection, palette: palette)
            topCell = cell
            return cell

        case let .label(title, first):
            let cell = (tableView.makeView(withIdentifier: SidebarLabelCell.identifier, owner: self) as? SidebarLabelCell) ?? SidebarLabelCell()
            cell.identifier = SidebarLabelCell.identifier
            cell.configure(title: title, first: first, palette: palette, style: style)
            return cell

        case let .project(group, open, summary):
            let cell = (tableView.makeView(withIdentifier: SidebarProjectCell.identifier, owner: self) as? SidebarProjectCell) ?? SidebarProjectCell()
            cell.identifier = SidebarProjectCell.identifier
            let pid = nativeString(group.project.id)
            let projectBadge = workbench.sidebar.serverBadges[pid].flatMap {
                ($0.offline || $0.id != workbench.sidebar.serverFilter) ? $0 : nil
            }
            cell.configure(
                project: group.project,
                expanded: open,
                summary: summary,
                serverBadge: projectBadge,
                hovered: hoveredRow == row,
                appearsActive: appearsActive,
                palette: palette,
                style: style
            ) { [weak self] in
                guard let self else { return }
                if group.project.isTaskWorkspace { self.workbench.selectHomeProject(nil); self.workbench.showHome() }
                else { self.workbench.showHome(projectId: group.project.id) }
            }
            return cell

        case let .session(session, showProject):
            let cell = (tableView.makeView(withIdentifier: SidebarSessionCell.identifier, owner: self) as? SidebarSessionCell) ?? SidebarSessionCell()
            cell.identifier = SidebarSessionCell.identifier
            let pid = nativeString(session.projectId)
            let sid = nativeString(session.id)
            let selected = workbench.sidebarRowSelected(session)
            let nowMillis = Int64(workbench.minute.timeIntervalSince1970 * 1000)
            let rawBadge = workbench.sidebar.serverBadges[sid]
            // Hide the row mark when the list is already scoped to this exact peer or nested under its project header.
            let rowServerBadge: ServerBadgeInfo? = showProject && rawBadge?.id != workbench.sidebar.serverFilter
                ? rawBadge
                : nil
            cell.configure(
                session: session,
                showProject: showProject,
                projectName: showProject ? workbench.sidebar.originProjectNames[pid] : nil,
                serverBadge: rowServerBadge,
                taskStatus: session.workItemId.flatMap { workbench.sidebar.taskStatuses[nativeString($0)] },
                selected: selected,
                unread: !selected && UnreadStore.shared.isUnread(session),
                hovered: hoveredRow == row,
                appearsActive: appearsActive,
                palette: palette,
                style: style,
                nowMillis: nowMillis
            )
            return cell

        case let .expand(_, hidden):
            let cell = (tableView.makeView(withIdentifier: SidebarLinkCell.identifier, owner: self) as? SidebarLinkCell) ?? SidebarLinkCell()
            cell.identifier = SidebarLinkCell.identifier
            cell.configure(symbol: "ellipsis", title: String(localized: "展开其余 \(hidden) 个会话"), hovered: hoveredRow == row, palette: palette, style: style)
            return cell

        case .collapse:
            let cell = (tableView.makeView(withIdentifier: SidebarLinkCell.identifier, owner: self) as? SidebarLinkCell) ?? SidebarLinkCell()
            cell.identifier = SidebarLinkCell.identifier
            cell.configure(symbol: "chevron.up", title: String(localized: "收起历史会话"), hovered: hoveredRow == row, palette: palette, style: style)
            return cell

        case .emptyProject:
            let cell = (tableView.makeView(withIdentifier: SidebarEmptyCell.identifier, owner: self) as? SidebarEmptyCell) ?? SidebarEmptyCell()
            cell.identifier = SidebarEmptyCell.identifier
            cell.configure(text: String(localized: "暂无会话"), centered: false, palette: palette, style: style)
            return cell

        case let .emptyList(message, canAdd):
            let cell = (tableView.makeView(withIdentifier: SidebarEmptyCell.identifier, owner: self) as? SidebarEmptyCell) ?? SidebarEmptyCell()
            cell.identifier = SidebarEmptyCell.identifier
            cell.configure(
                text: message,
                centered: true,
                buttonTitle: canAdd ? String(localized: "添加项目") : nil,
                palette: palette,
                style: style,
                onAction: canAdd ? actions.addProject : nil
            )
            return cell

        case let .contentSearch(needle):
            let cell = (tableView.makeView(withIdentifier: SidebarLinkCell.identifier, owner: self) as? SidebarLinkCell) ?? SidebarLinkCell()
            cell.identifier = SidebarLinkCell.identifier
            cell.configure(symbol: "magnifyingglass", title: String(localized: "在消息内容中搜索「\(needle)」"), hovered: hoveredRow == row, topOffset: Space.xs, palette: palette, style: style)
            return cell
        }
    }

    // MARK: Hover, Preload & Hover Card

    private func handleHoverMove(_ windowPoint: NSPoint) {
        let local = table.convert(windowPoint, from: nil)
        let row = table.row(at: local)
        let nextRow = (row > 0 && rows.indices.contains(row)) ? row : nil
        guard nextRow != hoveredRow else { return }

        let oldRow = hoveredRow
        hoveredRow = nextRow
        if let oldRow { setRowHoverVisual(oldRow, hovered: false) }
        if let nextRow { setRowHoverVisual(nextRow, hovered: true) }

        let nextSession: Session? = {
            guard let nextRow, case let .session(session, _) = rows[nextRow] else { return nil }
            return session
        }()
        let nextId = nextSession?.id
        if nextId != preloadedSessionId {
            if let old = preloadedSessionId { workbench.hover(sessionId: old, entered: false) }
            if let nextId { workbench.hover(sessionId: nextId, entered: true) }
            preloadedSessionId = nextId
        }

        if let session = nextSession, let nextRow,
           let anchor = table.view(atColumn: 0, row: nextRow, makeIfNecessary: false) {
            hoveredSessionId = session.id
            hoveredAnchor = anchor
            let pid = nativeString(session.projectId)
            let sid = nativeString(session.id)
            let now = Int64(workbench.minute.timeIntervalSince1970 * 1000)
            let info = sessionHoverInfo(
                session: session,
                project: workbench.sidebar.originRawProjectNames[pid],
                server: workbench.sidebar.serverBadges[sid],
                models: workbench.catalogs.cached(for: session)?.models ?? [],
                now: now
            )
            SessionHoverCardController.shared.schedule(info: info, palette: palette, anchor: anchor)
        } else if hoveredSessionId != nil {
            let anchor = hoveredAnchor
            hoveredSessionId = nil
            hoveredAnchor = nil
            SessionHoverCardController.shared.hide(anchor: anchor)
        }
    }

    private func clearHover() {
        if let oldRow = hoveredRow {
            hoveredRow = nil
            setRowHoverVisual(oldRow, hovered: false)
        }
        if let old = preloadedSessionId {
            preloadedSessionId = nil
            workbench.hover(sessionId: old, entered: false)
        }
        if hoveredSessionId != nil {
            let anchor = hoveredAnchor
            hoveredSessionId = nil
            hoveredAnchor = nil
            SessionHoverCardController.shared.hide(anchor: anchor)
        }
    }

    private func setRowHoverVisual(_ row: Int, hovered: Bool) {
        guard row >= 0, row < table.numberOfRows,
              let cell = table.view(atColumn: 0, row: row, makeIfNecessary: false) else { return }
        if let c = cell as? SidebarSessionCell { c.setHovered(hovered) }
        else if let c = cell as? SidebarProjectCell { c.setHovered(hovered) }
        else if let c = cell as? SidebarLinkCell { c.setHovered(hovered) }
    }

    // MARK: Click & Context Menu

    private func handleClick(_ row: Int) {
        guard rows.indices.contains(row) else { return }
        SessionHoverCardController.shared.hideNow()
        switch rows[row] {
        case let .session(session, _):
            workbench.sidebar.pick(session.id)
        case let .project(group, _, _):
            actions.toggleProjectCollapsed(group)
        case let .expand(group, _):
            workbench.sidebar.expandedProjects.insert(group.project.id)
        case let .collapse(group):
            workbench.sidebar.expandedProjects.remove(group.project.id)
        case let .contentSearch(needle):
            workbench.sidebar.openContentSearch(needle)
        case .topSection, .label, .emptyProject, .emptyList:
            break
        }
    }

    private func buildContextMenu(for row: Int) -> NSMenu? {
        guard rows.indices.contains(row) else { return nil }
        switch rows[row] {
        case let .session(session, _):
            return makeSessionMenu(session)
        case let .project(group, _, _):
            return makeProjectMenu(group.project)
        default:
            return nil
        }
    }

    private func makeSessionMenu(_ session: Session) -> NSMenu {
        let rowMenu = workbench.sidebarRowMenu(
            for: session,
            rename: { [actions] in actions.renameSession(session) },
            editTags: { [actions] in actions.editSessionTags(session) }
        )
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(MenuAction.item(String(localized: "在新窗口中打开"), rowMenu.openInWindow))
        if let compare = rowMenu.compare { menu.addItem(MenuAction.item(String(localized: "在右侧打开"), compare)) }
        menu.addItem(.separator())
        menu.addItem(MenuAction.item(session.pinnedAt == nil ? String(localized: "置顶") : String(localized: "取消置顶"), rowMenu.togglePin))
        menu.addItem(MenuAction.item(String(localized: "重命名…"), rowMenu.rename))
        if let editTags = rowMenu.editTags { menu.addItem(MenuAction.item(String(localized: "编辑标签…"), editTags)) }
        rowMenu.taskMenu?.append(to: menu)
        if let tabs = rowMenu.tabs, session.archivedAt == nil {
            if tabs.isKept(session.id) {
                menu.addItem(MenuAction.item(String(localized: "移出标签栏")) { tabs.close(session.id) })
            } else {
                menu.addItem(MenuAction.item(String(localized: "加入标签栏")) { tabs.add(session.id) })
            }
        }
        menu.addItem(.separator())
        if let reveal = rowMenu.reveal { menu.addItem(MenuAction.item(String(localized: "在 Finder 中显示项目"), reveal)) }
        menu.addItem(MenuAction.item(String(localized: "复制会话 ID")) { copyToPasteboard(session.nativeSessionId ?? session.id) })
        menu.addItem(.separator())
        menu.addItem(MenuAction.item(session.archivedAt == nil ? String(localized: "归档") : String(localized: "取消归档"), rowMenu.toggleArchive))
        if let delete = rowMenu.delete {
            let item = MenuAction.item(String(localized: "删除…"), delete)
            item.isEnabled = rowMenu.deleteEnabled
            menu.addItem(item)
        }
        return menu
    }

    private func makeProjectMenu(_ project: Project) -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        if project.isTaskWorkspace {
            menu.addItem(MenuAction.item(String(localized: "新建任务")) { [workbench] in
                workbench.selectHomeProject(nil)
                workbench.showHome()
            })
            return menu
        }
        menu.addItem(MenuAction.item(String(localized: "在 \(project.name) 中新建会话")) { [workbench] in
            workbench.showHome(projectId: project.id)
        })
        if !project.isSystemProject {
            menu.addItem(MenuAction.item(project.pinnedAt == nil ? String(localized: "置顶项目") : String(localized: "取消置顶")) { [workbench, actions] in
                Task { if let err = await workbench.updateProject(project, pinned: project.pinnedAt == nil) { actions.reportProjectError(err) } }
            })
        }
        menu.addItem(.separator())
        menu.addItem(MenuAction.item(String(localized: "重命名…")) { [actions] in actions.renameProject(project) })
        menu.addItem(MenuAction.item(String(localized: "编辑标签…")) { [actions] in actions.editProjectTags(project) })
        if workbench.isOnThisMac(project.id) {
            menu.addItem(.separator())
            menu.addItem(MenuAction.item(String(localized: "在 Finder 中显示")) {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: project.cwd)])
            })
            menu.addItem(MenuAction.item(String(localized: "在编辑器中打开")) {
                EditorLauncher.open(path: project.cwd, line: nil)
            })
        }
        menu.addItem(MenuAction.item(String(localized: "复制路径")) { copyToPasteboard(project.cwd) })
        if !workbench.isRemoteProject(project) {
            let isFav = favorites.favorite(at: project.cwd) != nil
            menu.addItem(MenuAction.item(isFav ? String(localized: "取消收藏此文件夹") : String(localized: "收藏此文件夹")) { [favorites] in
                Task { await favorites.toggle(project.cwd) }
            })
        }
        menu.addItem(.separator())
        menu.addItem(MenuAction.item(project.archivedAt == nil ? String(localized: "归档项目") : String(localized: "恢复项目")) { [workbench, actions] in
            Task { if let err = await workbench.updateProject(project, archived: project.archivedAt == nil) { actions.reportProjectError(err) } }
        })
        menu.addItem(MenuAction.item(String(localized: "删除项目…")) { [actions] in actions.deleteProject(project) })
        return menu
    }

    // MARK: Keyboard Navigation

    private func handleKey(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .control, .option])
        guard mods.isEmpty else { return false }
        switch event.keyCode {
        case 126: // Up
            move(-1)
            return true
        case 125: // Down
            move(1)
            return true
        case 36, 76: // Return / Enter
            NotificationCenter.default.post(name: .riffetFocusComposer, object: workbench)
            return true
        case 51, 117: // Delete / Forward Delete
            guard !actions.isInlineFilterFocused(), !(NSApp.keyWindow?.firstResponder is NSTextView) else { return false }
            if !workbench.showingHome, let session = workbench.selected, session.archivedAt == nil {
                Task { await workbench.update(session, archived: true) }
                return true
            }
            return false
        default:
            if event.charactersIgnoringModifiers == "/",
               !actions.isInlineFilterFocused(), !(NSApp.keyWindow?.firstResponder is NSTextView) {
                actions.openInlineFilter()
                return true
            }
            return false
        }
    }

    private func move(_ delta: Int) {
        let order = workbench.sidebar.visibleOrder
        guard !order.isEmpty else { return }
        let current = workbench.sidebar.picked ?? (workbench.page == nil && !workbench.showingHome ? workbench.selected?.id : nil)
        let nextIndex: Int
        if let index = order.firstIndex(where: { $0.id == current }) {
            nextIndex = min(max(index + delta, 0), order.count - 1)
        } else {
            nextIndex = delta > 0 ? 0 : order.count - 1
        }
        let id = order[nextIndex].id
        workbench.sidebar.pick(id)
        if let row = sessionRowById[nativeString(id)] {
            table.scrollRowToVisible(row)
        }
    }
}
