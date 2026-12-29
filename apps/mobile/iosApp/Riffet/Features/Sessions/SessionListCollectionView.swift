import SwiftUI
import UIKit
import RiffetKit

/// Cached native-UTF8 list projection owned by `SessionHomeView`, so tab switches, navigation pushes,
/// and unrelated `@State` updates skip re-filtering 1,500+ sessions and skip `UICollectionView` diffing.
@MainActor
final class SessionListProjectionCache {
    struct Fingerprint: Equatable {
        let presentation: HeldIdentity
        let filter: HomeFilter
        let grouping: HomeGrouping
        let scope: String?
        let tag: String?
        let query: String
        let messageSearchReady: Bool
        let collapsedProjects: Set<String>
        let filterCollapsed: Set<String>
        let openSessionID: String?
        let serverScope: String
        let serverPeerID: String?
        let approvalKeys: [String]
        let agentIconsVersion: Int
        let locale: String
        let paletteID: String
        let dark: Bool
        let dynamicType: DynamicTypeSize
        let sidebar: Bool
        let phone: Bool
    }

    private(set) var fingerprint: Fingerprint?
    private(set) var items: [HomeListItem] = []
    private(set) var ids: [String] = []
    private(set) var itemsByID: [String: HomeListItem] = [:]
    private(set) var token: Int = 0
    var hasSnapshot: Bool { fingerprint != nil }

    func resolve(fingerprint next: Fingerprint, build: () -> [HomeListItem]) -> Int {
        if fingerprint == next { return token }
        fingerprint = next
        let built = build()
        var nextIDs: [String] = []
        var nextMap: [String: HomeListItem] = [:]
        nextIDs.reserveCapacity(built.count)
        nextMap.reserveCapacity(built.count)
        for item in built {
            let id = ConversationRenderPlan.nativeKey(item.id)
            if nextMap.updateValue(item, forKey: id) == nil {
                nextIDs.append(id)
            }
        }
        items = built
        ids = nextIDs
        itemsByID = nextMap
        token &+= 1
        return token
    }
}

/// Pure UIKit `UICollectionView` backing `SessionHomeView` (120 Hz ProMotion SOTA).
/// Replaces SwiftUI `List` self-sizing & `ForEach` O(N) rebuilds with pooled pure-UIKit cells,
/// O(1) deterministic heights, native UIKit swipe actions, deferred `UIContextMenuConfiguration`,
/// and instant `itemsToken` fast-path on tab switches and navigation pushes.
struct SessionListCollectionView: UIViewControllerRepresentable {
    let workbench: Workbench
    let presentation: SessionListPresentation
    let projectIndex: SessionProjectIndex
    let cache: SessionListProjectionCache
    let itemsToken: Int
    let controlsRevision: Int
    let controlsHeader: AnyView?
    let emptyContent: AnyView?
    let cachedSearchContent: AnyView?
    let showsProjectScope: Bool
    let openSessionID: String?
    let sidebar: Bool
    let phone: Bool
    let dockInset: CGFloat
    let scrollToTop: Int
    let actions: SessionRowActions
    let palette: Palette
    let onRefresh: () async -> Void
    let onScrollActive: (Bool) -> Void

    func makeUIViewController(context: Context) -> Controller {
        Controller(config: self, environment: context.environment)
    }

    func updateUIViewController(_ controller: Controller, context: Context) {
        controller.update(self, environment: context.environment)
    }

    static func dismantleUIViewController(_ controller: Controller, coordinator: ()) {
        controller.tearDown()
    }

    @MainActor
    final class Controller: UIViewController, UICollectionViewDelegate {
        private static let controlsID = "__meta.controls"
        private static let emptyID = "__meta.empty"
        private static let cachedSearchID = "__meta.cachedSearch"

        private var config: SessionListCollectionView
        private var hostEnvironment: EnvironmentValues
        private var collectionView: UICollectionView!
        private var dataSource: UICollectionViewDiffableDataSource<Int, String>!
        private var controlsReg: UICollectionView.CellRegistration<UICollectionViewCell, String>!
        private var sectionHeaderReg: UICollectionView.CellRegistration<SessionSectionHeaderCell, String>!
        private var projectHeaderReg: UICollectionView.CellRegistration<SessionProjectHeaderCell, String>!
        private var sessionReg: UICollectionView.CellRegistration<SessionItemCell, String>!
        private var auxReg: UICollectionView.CellRegistration<UICollectionViewCell, String>!
        private var lastItemsToken: Int = -1
        private var lastControlsRevision: Int = -1
        private var lastScrollToTop: Int = 0
        private var lastPaletteID: String = ""
        private var lastOpenSessionID: String?
        private var lastHasEmpty: Bool = false
        private var lastHasCachedSearch: Bool = false
        private var refreshTask: Task<Void, Never>?
        private var scrolling = false

        init(config: SessionListCollectionView, environment: EnvironmentValues) {
            self.config = config
            self.hostEnvironment = environment
            self.lastScrollToTop = config.scrollToTop
            super.init(nibName: nil, bundle: nil)
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

        override func viewDidLoad() {
            super.viewDidLoad()
            attachToNavigationScroll()
            registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (controller: Controller, _: UITraitCollection) in
                guard controller.isViewLoaded, let ds = controller.dataSource else { return }
                var snap = ds.snapshot()
                let ids = snap.itemIdentifiers
                if !ids.isEmpty {
                    snap.reconfigureItems(ids)
                    ds.apply(snap, animatingDifferences: false)
                }
            }
        }

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            attachToNavigationScroll()
        }

        override func viewIsAppearing(_ animated: Bool) {
            super.viewIsAppearing(animated)
            attachToNavigationScroll()
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            attachToNavigationScroll()
        }

        /// Binds `collectionView` as the navigation page's content scroll view so UIKit collapses and reveals
        /// `.searchable`'s search bar and scroll-edge glass smoothly as the list scrolls.
        private func attachToNavigationScroll() {
            guard let cv = collectionView else { return }
            setContentScrollView(cv, for: .all)
            guard !config.sidebar else { return }
            var ancestor = parent
            while let current = ancestor {
                if current.navigationItem.searchController != nil || current.parent is UINavigationController {
                    current.setContentScrollView(cv, for: .all)
                    current.navigationItem.hidesSearchBarWhenScrolling = true
                    break
                }
                ancestor = current.parent
            }
        }

        override func loadView() {
            var listConfig = UICollectionLayoutListConfiguration(appearance: .plain)
            listConfig.showsSeparators = false
            listConfig.backgroundColor = .clear
            listConfig.leadingSwipeActionsConfigurationProvider = { [weak self] indexPath in
                self?.leadingSwipe(at: indexPath)
            }
            listConfig.trailingSwipeActionsConfigurationProvider = { [weak self] indexPath in
                self?.trailingSwipe(at: indexPath)
            }
            let layout = UICollectionViewCompositionalLayout.list(using: listConfig)
            let cv = UICollectionView(frame: .zero, collectionViewLayout: layout)
            cv.backgroundColor = .clear
            cv.alwaysBounceVertical = true
            cv.contentInset.bottom = config.dockInset
            cv.keyboardDismissMode = .interactive
            cv.delegate = self
            cv.accessibilityIdentifier = "sessionListCollection"
            if !config.sidebar {
                let refresh = UIRefreshControl()
                refresh.addTarget(self, action: #selector(handleRefresh(_:)), for: .valueChanged)
                cv.refreshControl = refresh
            }
            collectionView = cv
            view = cv

            controlsReg = UICollectionView.CellRegistration<UICollectionViewCell, String> { [weak self] cell, _, _ in
                cell.backgroundConfiguration = .clear()
                guard let self, let header = self.config.controlsHeader else { cell.contentConfiguration = nil; return }
                let env = self.hostEnvironment
                cell.contentConfiguration = UIHostingConfiguration { header.environment(\.self, env) }.margins(.all, 0)
            }
            sectionHeaderReg = UICollectionView.CellRegistration<SessionSectionHeaderCell, String> { [weak self] cell, _, id in
                guard let self, case let .header(_, title, count, first) = self.config.cache.itemsByID[id] else { return }
                cell.configure(title: title, count: count, first: first, palette: self.config.palette)
            }
            projectHeaderReg = UICollectionView.CellRegistration<SessionProjectHeaderCell, String> { [weak self] cell, _, id in
                guard let self, case let .project(project, count, collapsed, unreadCount, first) = self.config.cache.itemsByID[id] else { return }
                cell.configure(project: project, count: count, collapsed: collapsed, unreadCount: unreadCount, first: first, palette: self.config.palette)
            }
            sessionReg = UICollectionView.CellRegistration<SessionItemCell, String> { [weak self] cell, _, id in
                guard let self, case let .session(session, underProject) = self.config.cache.itemsByID[id] else { return }
                cell.configure(
                    session: session,
                    underProject: underProject,
                    showsProject: self.config.showsProjectScope && !underProject,
                    isOpen: self.config.openSessionID == session.id,
                    // Duo keeps the phone search and filters but uses compact rows beside a session.
                    sidebar: self.config.sidebar || self.hostEnvironment.padLayout.sessionColumns != nil,
                    phone: self.config.phone,
                    workbench: self.config.workbench,
                    presentation: self.config.presentation,
                    projectIndex: self.config.projectIndex,
                    palette: self.config.palette
                )
            }
            auxReg = UICollectionView.CellRegistration<UICollectionViewCell, String> { [weak self] cell, _, id in
                cell.backgroundConfiguration = .clear()
                guard let self else { return }
                let env = self.hostEnvironment
                if id == Self.emptyID, let empty = self.config.emptyContent {
                    cell.contentConfiguration = UIHostingConfiguration { empty.environment(\.self, env) }.margins(.all, 0)
                } else if id == Self.cachedSearchID, let search = self.config.cachedSearchContent {
                    cell.contentConfiguration = UIHostingConfiguration { search.environment(\.self, env) }.margins(.all, 0)
                } else if case let .approval(entry) = self.config.cache.itemsByID[id] {
                    let actions = self.config.actions
                    let workbench = self.config.workbench
                    cell.contentConfiguration = UIHostingConfiguration {
                        PluginApprovalRow(entry: entry, workbench: workbench) { actions.open(.approval(entry.serverId, entry.approval.key)) }
                            .environment(\.self, env)
                    }.margins(.all, 0)
                } else if case let .message(hit) = self.config.cache.itemsByID[id] {
                    let actions = self.config.actions
                    let title = self.config.presentation.sessionById(sessionId: hit.sessionId)?.shownTitle
                    cell.contentConfiguration = UIHostingConfiguration {
                        Button {
                            actions.open(.message(hit.sessionId, hit.sequence))
                        } label: {
                            HomeMessageHitLabel(title: title ?? String(localized: "会话", bundle: .riffet), hit: hit)
                        }
                        .buttonStyle(RiffetRowPressStyle.rounded)
                        .environment(\.self, env)
                    }.margins(.all, 0)
                } else {
                    cell.contentConfiguration = nil
                }
            }

            dataSource = UICollectionViewDiffableDataSource<Int, String>(collectionView: cv) { [weak self] collectionView, indexPath, id in
                guard let self else { return nil }
                if id == Self.controlsID {
                    return collectionView.dequeueConfiguredReusableCell(using: self.controlsReg, for: indexPath, item: id)
                }
                if id == Self.emptyID || id == Self.cachedSearchID {
                    return collectionView.dequeueConfiguredReusableCell(using: self.auxReg, for: indexPath, item: id)
                }
                guard let item = self.config.cache.itemsByID[id] else {
                    return collectionView.dequeueConfiguredReusableCell(using: self.auxReg, for: indexPath, item: id)
                }
                switch item {
                case .header:
                    return collectionView.dequeueConfiguredReusableCell(using: self.sectionHeaderReg, for: indexPath, item: id)
                case .project:
                    return collectionView.dequeueConfiguredReusableCell(using: self.projectHeaderReg, for: indexPath, item: id)
                case .session:
                    return collectionView.dequeueConfiguredReusableCell(using: self.sessionReg, for: indexPath, item: id)
                case .approval, .message:
                    return collectionView.dequeueConfiguredReusableCell(using: self.auxReg, for: indexPath, item: id)
                }
            }

            applySnapshot(initial: true)
        }

        func update(_ next: SessionListCollectionView, environment: EnvironmentValues) {
            let prevScrollToTop = lastScrollToTop
            config = next
            hostEnvironment = environment
            guard isViewLoaded else { return }

            if collectionView.contentInset.bottom != next.dockInset { collectionView.contentInset.bottom = next.dockInset }
            if next.scrollToTop != prevScrollToTop {
                lastScrollToTop = next.scrollToTop
                collectionView.setContentOffset(CGPoint(x: 0, y: -collectionView.adjustedContentInset.top), animated: !UIAccessibility.isReduceMotionEnabled)
            }

            let hasEmpty = next.emptyContent != nil
            let hasCachedSearch = next.cachedSearchContent != nil
            let itemsChanged = next.itemsToken != lastItemsToken || hasEmpty != lastHasEmpty || hasCachedSearch != lastHasCachedSearch
            let paletteChanged = next.palette.id != lastPaletteID
            let openChanged = next.openSessionID != lastOpenSessionID
            let controlsChanged = !next.sidebar && next.controlsRevision != lastControlsRevision

            // Fast O(1) no-op on tab switch & navigation push when nothing in the list actually changed.
            if !itemsChanged && !paletteChanged && !openChanged && !controlsChanged {
                return
            }

            if !itemsChanged && !paletteChanged {
                var snap = dataSource.snapshot()
                var reconfig: [String] = []
                if controlsChanged && snap.indexOfItem(Self.controlsID) != nil {
                    reconfig.append(Self.controlsID)
                    lastControlsRevision = next.controlsRevision
                }
                if openChanged {
                    if let prev = lastOpenSessionID, snap.indexOfItem(prev) != nil { reconfig.append(prev) }
                    if let cur = next.openSessionID, snap.indexOfItem(cur) != nil { reconfig.append(cur) }
                    lastOpenSessionID = next.openSessionID
                }
                if !reconfig.isEmpty {
                    snap.reconfigureItems(reconfig)
                    dataSource.apply(snap, animatingDifferences: false)
                }
                return
            }

            applySnapshot(initial: false)
        }

        private func applySnapshot(initial: Bool) {
            let next = config
            lastItemsToken = next.itemsToken
            lastControlsRevision = next.controlsRevision
            lastPaletteID = next.palette.id
            lastOpenSessionID = next.openSessionID
            lastHasEmpty = next.emptyContent != nil
            lastHasCachedSearch = next.cachedSearchContent != nil

            var allIDs: [String] = []
            allIDs.reserveCapacity(next.cache.ids.count + 3)
            if !next.sidebar && next.controlsHeader != nil { allIDs.append(Self.controlsID) }
            allIDs.append(contentsOf: next.cache.ids)
            if next.emptyContent != nil { allIDs.append(Self.emptyID) }
            if next.cachedSearchContent != nil { allIDs.append(Self.cachedSearchID) }

            var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
            snapshot.appendSections([0])
            snapshot.appendItems(allIDs, toSection: 0)
            if !initial {
                // Reconfigure all surviving existing IDs so UIKit's prefetched/prepared off-screen cells
                // also refresh (UICollectionViewDiffableDataSource only invokes the cell provider for
                // materialized or prepared cells, keeping cost O(visible + prefetched)).
                let previousSet = Set(dataSource.snapshot().itemIdentifiers)
                let surviving = allIDs.filter { previousSet.contains($0) }
                if !surviving.isEmpty { snapshot.reconfigureItems(surviving) }
            }
            dataSource.apply(snapshot, animatingDifferences: false)
        }

        @objc private func handleRefresh(_ control: UIRefreshControl) {
            refreshTask?.cancel()
            refreshTask = Task { @MainActor [weak self, weak control] in
                guard let self else { return }
                await self.config.onRefresh()
                control?.endRefreshing()
            }
        }

        // MARK: - Selection, Swipe & Deferred Context Menus

        func collectionView(_ collectionView: UICollectionView, didSelectItemAt indexPath: IndexPath) {
            collectionView.deselectItem(at: indexPath, animated: false)
        }

        // Navigation belongs to activation, including a pointer click or keyboard activation in a split view.
        func collectionView(_ collectionView: UICollectionView, performPrimaryActionForItemAt indexPath: IndexPath) {
            guard let id = dataSource.itemIdentifier(for: indexPath),
                  let item = config.cache.itemsByID[id] else { return }
            switch item {
            case let .session(session, _):
                config.actions.open(.session(session.id, session.state == .waiting))
            case let .project(project, _, _, _, _):
                config.actions.toggleProject(project.id)
            case let .approval(entry):
                config.actions.open(.approval(entry.serverId, entry.approval.key))
            case .header, .message:
                break
            }
        }

        func collectionView(_ collectionView: UICollectionView, shouldHighlightItemAt indexPath: IndexPath) -> Bool {
            guard let id = dataSource.itemIdentifier(for: indexPath),
                  let item = config.cache.itemsByID[id] else { return false }
            switch item {
            case .session, .project, .approval: return true
            case .header, .message: return false
            }
        }

        private func leadingSwipe(at indexPath: IndexPath) -> UISwipeActionsConfiguration? {
            guard let id = dataSource.itemIdentifier(for: indexPath),
                  case let .session(session, _) = config.cache.itemsByID[id] else { return nil }
            let workbench = config.workbench
            let title = session.pinnedAt == nil ? String(localized: "置顶", bundle: .riffet) : String(localized: "取消置顶", bundle: .riffet)
            let action = UIContextualAction(style: .normal, title: title) { _, _, done in
                Task { @MainActor in await workbench.update(session, pinned: session.pinnedAt == nil) }
                done(true)
            }
            action.image = UIImage(systemName: "pin")
            action.backgroundColor = config.palette.uiColor(\.accent)
            let cfg = UISwipeActionsConfiguration(actions: [action])
            cfg.performsFirstActionWithFullSwipe = false
            return cfg
        }

        private func trailingSwipe(at indexPath: IndexPath) -> UISwipeActionsConfiguration? {
            guard let id = dataSource.itemIdentifier(for: indexPath),
                  case let .session(session, _) = config.cache.itemsByID[id] else { return nil }
            let workbench = config.workbench
            let title = session.archivedAt == nil ? String(localized: "归档", bundle: .riffet) : String(localized: "恢复", bundle: .riffet)
            let action = UIContextualAction(style: .normal, title: title) { _, _, done in
                Task { @MainActor in await workbench.update(session, archived: session.archivedAt == nil) }
                done(true)
            }
            action.image = UIImage(systemName: "archivebox")
            action.backgroundColor = config.palette.uiColor(\.fg3)
            let cfg = UISwipeActionsConfiguration(actions: [action])
            cfg.performsFirstActionWithFullSwipe = false
            return cfg
        }

        func collectionView(_ collectionView: UICollectionView, contextMenuConfigurationForItemsAt indexPaths: [IndexPath], point: CGPoint) -> UIContextMenuConfiguration? {
            guard let indexPath = indexPaths.first,
                  let id = dataSource.itemIdentifier(for: indexPath),
                  let item = config.cache.itemsByID[id] else { return nil }
            let workbench = config.workbench
            let actions = config.actions
            switch item {
            case let .project(project, _, _, _, _):
                guard project.system == nil else { return nil }
                return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
                    let title = project.pinnedAt == nil ? String(localized: "置顶项目", bundle: .riffet) : String(localized: "取消置顶", bundle: .riffet)
                    let sym = project.pinnedAt == nil ? "pin" : "pin.slash"
                    return UIMenu(children: [
                        UIAction(title: title, image: UIImage(systemName: sym)) { _ in actions.toggleProjectPin(project) }
                    ])
                }
            case let .session(session, _):
                let task = session.workItemId.flatMap { config.presentation.workItemOf(workItemId: $0) }
                let palette = config.palette
                let traits = collectionView.traitCollection
                return UIContextMenuConfiguration(identifier: nil, previewProvider: {
                    let preview = SessionRowPreview(session: session, workbench: workbench)
                        .environment(\.palette, palette)
                        .environment(\.pluginState, workbench.plugins)
                    let host = UIHostingController(rootView: preview)
                    host.view.backgroundColor = .clear
                    host.sizingOptions = .preferredContentSize
                    return host
                }) { _ in
                    var primaryItems: [UIMenuElement] = []
                    if let task, workbench.api != nil {
                        let statusAction: (String) -> UIAction = { status in
                            let icon = TaskStatusIcon.uiImage(status: status, cutoutColor: palette.uiColor(\.bgPopover), palette: palette, traits: traits, size: 16)
                            return UIAction(title: TaskStatusIcon.label(status), image: icon, state: task.status == status ? .on : .off) { _ in
                                guard task.status != status else { return }
                                Task { @MainActor in
                                    do { _ = try await workbench.updateWorkItemStatus(id: task.id, status: status) }
                                    catch { RiffetToastCenter.shared.error(error.riffetMessage) }
                                }
                            }
                        }
                        let currentIcon = TaskStatusIcon.uiImage(status: task.status, cutoutColor: palette.uiColor(\.bgPopover), palette: palette, traits: traits, size: 16)
                        let statusMenu = UIMenu(
                            title: String(localized: "任务状态", bundle: .riffet),
                            subtitle: TaskStatusIcon.label(task.status),
                            image: currentIcon,
                            children: [
                                UIMenu(options: .displayInline, children: TaskStatusIcon.primaryStatuses.map(statusAction)),
                                UIMenu(options: .displayInline, children: TaskStatusIcon.secondaryStatuses.map(statusAction)),
                            ]
                        )
                        primaryItems.append(statusMenu)
                    }
                    primaryItems.append(contentsOf: [
                        UIAction(title: String(localized: "重命名", bundle: .riffet), image: UIImage(systemName: "pencil")) { _ in actions.rename(session) },
                        UIAction(title: String(localized: "编辑标签", bundle: .riffet), image: UIImage(systemName: "tag")) { _ in actions.tag(session) },
                        UIAction(
                            title: session.pinnedAt == nil ? String(localized: "置顶", bundle: .riffet) : String(localized: "取消置顶", bundle: .riffet),
                            image: UIImage(systemName: session.pinnedAt == nil ? "pin" : "pin.slash")
                        ) { _ in Task { @MainActor in await workbench.update(session, pinned: session.pinnedAt == nil) } },
                        UIAction(
                            title: session.archivedAt == nil ? String(localized: "归档", bundle: .riffet) : String(localized: "恢复", bundle: .riffet),
                            image: UIImage(systemName: session.archivedAt == nil ? "archivebox" : "arrow.uturn.backward")
                        ) { _ in Task { @MainActor in await workbench.update(session, archived: session.archivedAt == nil) } },
                    ])
                    var children: [UIMenuElement] = [UIMenu(options: .displayInline, children: primaryItems)]
                    if workbench.homeList.canDeleteSessions {
                        let del = UIAction(title: String(localized: "删除…", bundle: .riffet), image: UIImage(systemName: "trash"), attributes: workbench.deletionLoading != nil ? [.destructive, .disabled] : [.destructive]) { _ in
                            Task { @MainActor in await workbench.requestDeletion(session) }
                        }
                        children.append(UIMenu(options: .displayInline, children: [del]))
                    }
                    return UIMenu(children: children)
                }
            case .header, .approval, .message:
                return nil
            }
        }

        // MARK: - Scroll Interaction Signals

        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) { setScrolling(true) }
        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) { if !decelerate { setScrolling(false) } }
        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { setScrolling(false) }

        private func setScrolling(_ active: Bool) {
            guard scrolling != active else { return }
            scrolling = active
            config.onScrollActive(active)
            if active { IOSTempo.shared.beginScroll() } else { IOSTempo.shared.endScroll() }
        }

        func tearDown() {
            refreshTask?.cancel()
            refreshTask = nil
            setScrolling(false)
            collectionView?.delegate = nil
        }
    }
}

// MARK: - Pure UIKit Pooled Cells (Deterministic O(1) Height, Zero SwiftUI Overhead)

@MainActor
private final class SessionSectionHeaderCell: UICollectionViewCell {
    private let titleLabel = UILabel()
    private let countLabel = UILabel()
    private var topPadding: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundConfiguration = .clear()
        titleLabel.numberOfLines = 1
        countLabel.numberOfLines = 1
        contentView.addSubview(titleLabel)
        contentView.addSubview(countLabel)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    func configure(title: String, count: Int, first: Bool, palette: Palette) {
        topPadding = first ? 0 : RiffetMetrics.groupGap * 2
        let font = RiffetText.caption.uiFont(weight: .medium, compatibleWith: traitCollection)
        titleLabel.font = font
        titleLabel.textColor = palette.uiColor(\.fg)
        titleLabel.text = title
        countLabel.font = RiffetSans.uiFont(size: font.pointSize, weight: .regular, monospacedDigits: true)
        countLabel.textColor = palette.uiColor(\.fg3)
        countLabel.text = "\(count)"
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let inset = RiffetMetrics.pageInset
        let h = titleLabel.font.lineHeight
        let y = topPadding
        let titleSize = titleLabel.sizeThatFits(CGSize(width: max(0, contentView.bounds.width - inset * 2 - 40), height: h))
        titleLabel.frame = CGRect(x: inset, y: y, width: titleSize.width, height: ceil(h))
        let countSize = countLabel.sizeThatFits(CGSize(width: 60, height: h))
        countLabel.frame = CGRect(x: titleLabel.frame.maxX + 6, y: y, width: countSize.width, height: ceil(h))
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let fitted = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        let lineH = ceil(RiffetText.caption.uiFont(weight: .medium, compatibleWith: traitCollection).lineHeight)
        fitted.size = CGSize(width: layoutAttributes.size.width, height: topPadding + lineH + RiffetMetrics.floatingGap / 2)
        return fitted
    }
}

@MainActor
private final class SessionProjectHeaderCell: UICollectionViewCell {
    private let chevronView = UIImageView()
    private let titleLabel = UILabel()
    private let pinView = UIImageView()
    private let countLabel = UILabel()
    private let unreadDot = UIView()
    private let unreadLabel = UILabel()
    private var topPadding: CGFloat = 0

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundConfiguration = .clear()
        chevronView.contentMode = .center
        pinView.contentMode = .center
        titleLabel.numberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingTail
        countLabel.numberOfLines = 1
        unreadDot.layer.cornerRadius = RiffetMetrics.selectionRadius / 2
        unreadLabel.numberOfLines = 1
        for v: UIView in [chevronView, titleLabel, pinView, countLabel, unreadDot, unreadLabel] {
            contentView.addSubview(v)
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    func configure(project: Project, count: Int, collapsed: Bool, unreadCount: Int, first: Bool, palette: Palette) {
        topPadding = first ? 0 : RiffetMetrics.groupGap * 2
        let font = RiffetText.caption.uiFont(weight: .medium, compatibleWith: traitCollection)
        let symCfg = UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.85, weight: .semibold)
        chevronView.image = UIImage(systemName: collapsed ? "chevron.right" : "chevron.down", withConfiguration: symCfg)
        chevronView.tintColor = palette.uiColor(\.fg)
        titleLabel.font = font
        titleLabel.textColor = palette.uiColor(\.fg)
        titleLabel.text = project.name
        pinView.isHidden = project.pinnedAt == nil
        if !pinView.isHidden {
            pinView.image = UIImage(systemName: "pin", withConfiguration: UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.85, weight: .regular))
            pinView.tintColor = palette.uiColor(\.fg4)
        }
        countLabel.font = font
        countLabel.textColor = palette.uiColor(\.fg)
        countLabel.text = "\(count)"
        let showUnread = collapsed && unreadCount > 0
        unreadDot.isHidden = !showUnread
        unreadLabel.isHidden = !showUnread
        if showUnread {
            unreadDot.backgroundColor = palette.uiColor(\.accent)
            unreadLabel.font = RiffetSans.uiFont(size: font.pointSize, weight: .regular, monospacedDigits: true)
            unreadLabel.textColor = palette.uiColor(\.accent)
            unreadLabel.text = "\(unreadCount)"
        }
        isAccessibilityElement = true
        accessibilityTraits = .button
        accessibilityLabel = "\(project.name)，\(count) 个会话"
        accessibilityValue = collapsed ? String(localized: "已折叠", bundle: .riffet) : String(localized: "已展开", bundle: .riffet)
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let inset = RiffetMetrics.pageInset
        let w = contentView.bounds.width
        let lineH = ceil(titleLabel.font.lineHeight)
        let y = topPadding
        chevronView.frame = CGRect(x: inset, y: y, width: 12, height: lineH)
        var rightEdge = w - inset
        if !unreadLabel.isHidden {
            let uw = ceil(unreadLabel.sizeThatFits(CGSize(width: 48, height: lineH)).width)
            unreadLabel.frame = CGRect(x: rightEdge - uw, y: y, width: uw, height: lineH)
            unreadDot.frame = CGRect(x: unreadLabel.frame.minX - 10, y: y + (lineH - 6) / 2, width: 6, height: 6)
            rightEdge = unreadDot.frame.minX - 8
        }
        let countW = ceil(countLabel.sizeThatFits(CGSize(width: 60, height: lineH)).width)
        let pinW: CGFloat = pinView.isHidden ? 0 : 14
        let maxTitleW = max(0, rightEdge - (chevronView.frame.maxX + 6) - countW - 6 - (pinW > 0 ? pinW + 6 : 0))
        let titleW = min(maxTitleW, ceil(titleLabel.sizeThatFits(CGSize(width: maxTitleW, height: lineH)).width))
        titleLabel.frame = CGRect(x: chevronView.frame.maxX + 6, y: y, width: titleW, height: lineH)
        var x = titleLabel.frame.maxX + 6
        if !pinView.isHidden {
            pinView.frame = CGRect(x: x, y: y, width: pinW, height: lineH)
            x += pinW + 6
        }
        countLabel.frame = CGRect(x: x, y: y, width: countW, height: lineH)
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let fitted = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        let lineH = ceil(RiffetText.caption.uiFont(weight: .medium, compatibleWith: traitCollection).lineHeight)
        fitted.size = CGSize(width: layoutAttributes.size.width, height: topPadding + lineH + RiffetMetrics.floatingGap / 2)
        return fitted
    }
}

@MainActor
private final class SessionItemCell: UICollectionViewCell {
    private let pillView = UIView()
    private let markContainer = UIView()
    private let markImageView = UIImageView()
    private let ringLayer = CAShapeLayer()
    private let taskBadgeCutout = UIView()
    private let taskBadgeImageView = UIImageView()
    private let titleLabel = UILabel()
    private let serverBadgeLabel = UILabel()
    private let unreadDot = UIView()
    private let timeLabel = UILabel()
    private let subtitleLabel = UILabel()

    private var sidebar = false
    private var running = false
    private var ringColor: UIColor?
    private var iconTask: Task<Void, Never>?
    private var iconRequestKey = ""
    private var cachedHeight: CGFloat = RiffetMetrics.sessionRowHeight

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundConfiguration = .clear()
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (cell: SessionItemCell, _) in
            if let color = cell.ringColor {
                cell.ringLayer.strokeColor = color.resolvedColor(with: cell.traitCollection).cgColor
            }
        }

        pillView.layer.cornerRadius = RiffetMetrics.controlRadius
        pillView.layer.cornerCurve = .continuous
        contentView.addSubview(pillView)

        markContainer.layer.cornerRadius = RiffetMetrics.iconSlot / 2
        markContainer.layer.cornerCurve = .continuous
        markImageView.contentMode = .scaleAspectFit
        markContainer.addSubview(markImageView)

        ringLayer.fillColor = nil
        ringLayer.lineCap = .round
        ringLayer.lineWidth = 1.75
        ringLayer.isHidden = true
        markContainer.layer.addSublayer(ringLayer)
        pillView.addSubview(markContainer)

        taskBadgeCutout.isHidden = true
        taskBadgeImageView.contentMode = .scaleAspectFit
        taskBadgeCutout.addSubview(taskBadgeImageView)
        pillView.addSubview(taskBadgeCutout)

        titleLabel.numberOfLines = 1
        titleLabel.lineBreakMode = .byTruncatingTail
        serverBadgeLabel.numberOfLines = 1
        serverBadgeLabel.lineBreakMode = .byTruncatingTail
        unreadDot.layer.cornerRadius = RiffetMetrics.floatingGap / 2
        timeLabel.numberOfLines = 1
        timeLabel.textAlignment = .right
        subtitleLabel.numberOfLines = 1
        subtitleLabel.lineBreakMode = .byTruncatingTail

        for v: UIView in [titleLabel, serverBadgeLabel, unreadDot, timeLabel, subtitleLabel] {
            pillView.addSubview(v)
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

    override func prepareForReuse() {
        super.prepareForReuse()
        iconTask?.cancel()
        iconTask = nil
        iconRequestKey = ""
        ringLayer.removeAllAnimations()
        ringLayer.isHidden = true
        running = false
        taskBadgeCutout.isHidden = true
        taskBadgeImageView.image = nil
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applyRunningAnimation()
    }

    private func applyRunningAnimation() {
        let shouldSpin = running && window != nil && !UIAccessibility.isReduceMotionEnabled
        guard shouldSpin else {
            ringLayer.removeAnimation(forKey: "spin")
            return
        }
        if ringLayer.animation(forKey: "spin") != nil { return }
        let anim = CABasicAnimation(keyPath: "transform.rotation.z")
        anim.fromValue = 0
        anim.toValue = Double.pi * 2
        anim.duration = 1.05
        anim.repeatCount = .infinity // motion-loop: active session row spinner, gated on window & Reduce Motion
        anim.isRemovedOnCompletion = false
        ringLayer.add(anim, forKey: "spin")
    }

    override var isHighlighted: Bool {
        didSet { pillView.alpha = isHighlighted ? 0.7 : 1.0 }
    }

    func configure(
        session: Session,
        underProject: Bool,
        showsProject: Bool,
        isOpen: Bool,
        sidebar: Bool,
        phone: Bool,
        workbench: Workbench,
        presentation: SessionListPresentation,
        projectIndex: SessionProjectIndex,
        palette: Palette
    ) {
        self.sidebar = sidebar
        let unseen = !isOpen && SidebarModelKt.isDoneUnseen(session: session)
        let isRunning = session.state.isActive && session.state != .waiting
        self.running = isRunning

        pillView.backgroundColor = isOpen ? palette.uiColor(\.bgActive) : .clear

        let titleFont = RiffetText.rowTitle.uiFont(weight: !sidebar && unseen ? .medium : nil, compatibleWith: traitCollection)
        let captionFont = RiffetText.caption.uiFont(monospacedDigits: true, compatibleWith: traitCollection)
        let detailFont = RiffetText.rowDetail.uiFont(compatibleWith: traitCollection)
        cachedHeight = sidebar
            ? max(RiffetMetrics.hitTarget, ceil(titleFont.lineHeight + 20))
            : max(RiffetMetrics.sessionRowHeight, ceil(titleFont.lineHeight + detailFont.lineHeight + 22))

        // Mark / glyph + optional task status badge (matches SwiftUI `SessionMark`: bare 28pt brand mark, ring outside)
        let markSize: CGFloat = sidebar ? RiffetMetrics.pageInset : SessionMark.size
        let serverID = workbench.serverOf(session.id)
        let nextIconKey = "\(session.id)|\(session.agentID)|\(serverID)|\(palette.id)"
        markContainer.backgroundColor = .clear
        markImageView.image = AgentMarkImageCache.image(
            for: session.agentID,
            size: markSize,
            palette: palette,
            traits: traitCollection,
            plugins: workbench.plugins,
            serverID: serverID
        )
        if !AgentGlyph.hasMark(session.agentID), workbench.plugins.agentIcon(session.agentID, serverID: serverID) == nil {
            if iconRequestKey != nextIconKey {
                iconTask?.cancel()
                iconRequestKey = nextIconKey
                let plugins = workbench.plugins
                let agentID = session.agentID
                iconTask = Task { @MainActor [weak self] in
                    await plugins.loadAgentIcon(agentID, serverID: serverID)
                    guard let self, !Task.isCancelled, self.iconRequestKey == nextIconKey else { return }
                    self.markImageView.image = AgentMarkImageCache.image(
                        for: agentID,
                        size: markSize,
                        palette: palette,
                        traits: self.traitCollection,
                        plugins: plugins,
                        serverID: serverID
                    )
                }
            }
        } else {
            iconTask?.cancel()
            iconTask = nil
            iconRequestKey = nextIconKey
        }
        updateRunningRing(active: isRunning, color: palette.uiColor(\.fg3))

        let task = session.workItemId.flatMap { presentation.workItemOf(workItemId: $0) }
        let failedUnseen = session.state == .failed && unseen
        let needsAttention = session.state == .waiting || failedUnseen
        if !sidebar, let task, !phone || (!isRunning && !needsAttention) {
            let cutout = isOpen ? palette.uiColor(\.bgActive) : palette.uiColor(\.bg)
            taskBadgeCutout.isHidden = false
            taskBadgeCutout.backgroundColor = cutout
            taskBadgeImageView.image = TaskStatusIcon.uiImage(status: task.status, cutoutColor: cutout, palette: palette, traits: traitCollection, size: 14)
        } else {
            taskBadgeCutout.isHidden = true
            taskBadgeImageView.image = nil
        }

        // Title
        let name = session.shownTitle.isEmpty ? String(localized: "未命名会话", bundle: .riffet) : session.shownTitle
        titleLabel.font = titleFont
        titleLabel.textColor = session.archivedAt == nil ? palette.uiColor(\.fg) : palette.uiColor(\.fg2)
        titleLabel.text = name

        // Put the icon before the alias so even a truncated label keeps the offline state.
        let badge = HomeServersKt.serverBadgeFor(objectId: session.id, list: presentation.list)
        serverBadgeLabel.isHidden = badge == nil
        if let badge {
            let font = RiffetText.caption.uiFont(compatibleWith: traitCollection)
            let iconFont = RiffetText.caption.symbolUIFont(compatibleWith: traitCollection)
            let color = palette.uiColor(\.fg3)
            let source = NSMutableAttributedString(string: "")
            if sidebar || badge.offline || !badge.multiPeer {
                let icon = NSTextAttachment()
                icon.image = UIImage(systemName: badge.offline ? "icloud.slash" : "link",
                                     withConfiguration: UIImage.SymbolConfiguration(font: iconFont))?
                    .withTintColor(color, renderingMode: .alwaysOriginal)
                source.append(NSAttributedString(attachment: icon))
            }
            if !sidebar && badge.multiPeer {
                source.append(NSAttributedString(string: (badge.offline ? " " : "") + badge.alias,
                                                 attributes: [.font: font, .foregroundColor: color]))
            }
            serverBadgeLabel.font = font
            serverBadgeLabel.attributedText = source
        } else {
            serverBadgeLabel.attributedText = nil
        }

        // Unread dot
        unreadDot.isHidden = !unseen
        unreadDot.backgroundColor = palette.uiColor(\.accent)
        let dotSide: CGFloat = sidebar ? 6 : RiffetMetrics.floatingGap
        unreadDot.layer.cornerRadius = dotSide / 2

        // Time / waiting label
        let timeText = sessionRowTime(SidebarModelKt.activityAt(session: session))
        if sidebar && session.state == .waiting {
            timeLabel.font = RiffetText.caption.uiFont(weight: .medium, compatibleWith: traitCollection)
            timeLabel.textColor = palette.uiColor(\.warning)
            timeLabel.text = String(localized: "等待你", bundle: .riffet)
        } else {
            timeLabel.font = captionFont
            timeLabel.textColor = palette.uiColor(\.fg3)
            timeLabel.text = timeText
        }

        // Subtitle (phone list only)
        subtitleLabel.isHidden = sidebar
        if !sidebar {
            let statusInfo: (String, UIColor?)? = {
                if session.state == .waiting { return (String(localized: "等待你", bundle: .riffet), palette.uiColor(\.warning)) }
                if failedUnseen { return (String(localized: "失败", bundle: .riffet), palette.uiColor(\.danger)) }
                if phone && isRunning { return (runningElapsed(session), nil) }
                if let task { return (TaskStatusIcon.label(task.status), task.status == "review" ? palette.uiColor(\.warning) : nil) }
                if session.state.isActive { return (runningElapsed(session), nil) }
                return nil
            }()
            let detail: String = {
                if failedUnseen, let reason = session.error?.split(whereSeparator: \.isNewline).first.map(String.init), !reason.isEmpty { return reason }
                if showsProject {
                    let origin = projectIndex.resolved(in: presentation.list, showArchived: true)[session.projectId]
                    return presentation.projectNameOf(projectId: origin?.id ?? session.projectId) ?? origin?.name ?? String(localized: "项目", bundle: .riffet)
                }
                return workbench.agentLabel(session.agentID)
            }()
            let fg3 = palette.uiColor(\.fg3)
            if let (word, tone) = statusInfo {
                let attr = NSMutableAttributedString(
                    string: word,
                    attributes: [
                        .font: tone == nil ? detailFont : RiffetText.rowDetail.uiFont(weight: .medium, compatibleWith: traitCollection),
                        .foregroundColor: tone ?? fg3,
                    ]
                )
                if !detail.isEmpty {
                    attr.append(NSAttributedString(string: " · ", attributes: [.font: detailFont, .foregroundColor: palette.uiColor(\.fg4)]))
                    attr.append(NSAttributedString(string: detail, attributes: [.font: detailFont, .foregroundColor: fg3]))
                }
                subtitleLabel.attributedText = attr
            } else {
                subtitleLabel.attributedText = nil
                subtitleLabel.font = detailFont
                subtitleLabel.textColor = fg3
                subtitleLabel.text = detail
            }
        }

        accessibilityIdentifier = "session.\(session.id)"
        isAccessibilityElement = true
        accessibilityTraits = isOpen ? [.button, .selected] : .button
        accessibilityLabel = "\(name)，\(timeText)"
        let statusLabel = subtitleLabel.attributedText?.string ?? subtitleLabel.text
        let values = [phone ? statusLabel : nil, badge?.label].compactMap { $0 }
        accessibilityValue = values.isEmpty ? nil : values.joined(separator: "，")
        setNeedsLayout()
    }

    private func updateRunningRing(active: Bool, color: UIColor) {
        ringColor = color
        ringLayer.strokeColor = color.resolvedColor(with: traitCollection).cgColor
        ringLayer.isHidden = !active
        applyRunningAnimation()
    }

    private func runningElapsed(_ session: Session) -> String {
        guard let since = ServerTime.date(session.activeSince) else { return session.state.label }
        let minutes = max(0, Int(Date.now.timeIntervalSince(since) / 60))
        if minutes < 1 { return String(localized: "刚开始", bundle: .riffet) }
        if minutes < 60 { return String(localized: "运行 \(minutes) 分钟", bundle: .riffet) }
        if minutes < 1_440 { return String(localized: "运行 \(minutes / 60) 小时", bundle: .riffet) }
        return String(localized: "运行 \(minutes / 1_440) 天", bundle: .riffet)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let outerInset: CGFloat = 8
        pillView.frame = CGRect(x: outerInset, y: 0, width: max(0, contentView.bounds.width - outerInset * 2), height: contentView.bounds.height)
        let pw = pillView.bounds.width
        let ph = pillView.bounds.height
        let padX = RiffetMetrics.floatingGap

        let slotSide: CGFloat = sidebar ? RiffetMetrics.pageInset : SessionMark.size
        markContainer.frame = CGRect(x: padX, y: (ph - slotSide) / 2, width: slotSide, height: slotSide)
        markContainer.layer.cornerRadius = slotSide / 2
        markImageView.frame = markContainer.bounds

        if !ringLayer.isHidden {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            let ringInset: CGFloat = sidebar ? -2 : -4
            ringLayer.frame = markContainer.bounds.insetBy(dx: ringInset, dy: ringInset)
            let r = ringLayer.bounds.width / 2 - 1
            ringLayer.path = UIBezierPath(arcCenter: CGPoint(x: ringLayer.bounds.midX, y: ringLayer.bounds.midY), radius: r, startAngle: -.pi / 2, endAngle: -.pi / 2 + .pi * 1.4, clockwise: true).cgPath
            CATransaction.commit()
        }
        if !taskBadgeCutout.isHidden {
            let badgeOuter: CGFloat = 18
            let badgeInner: CGFloat = 14
            taskBadgeCutout.layer.cornerRadius = badgeOuter / 2
            taskBadgeCutout.frame = CGRect(
                x: markContainer.frame.maxX - badgeOuter + 5,
                y: markContainer.frame.maxY - badgeOuter + 5,
                width: badgeOuter,
                height: badgeOuter
            )
            taskBadgeImageView.frame = CGRect(
                x: (badgeOuter - badgeInner) / 2,
                y: (badgeOuter - badgeInner) / 2,
                width: badgeInner,
                height: badgeInner
            )
        }

        let textX = markContainer.frame.maxX + RiffetMetrics.groupGap
        let rightLimit = pw - padX
        let titleH = ceil(titleLabel.font.lineHeight)
        let detailH = sidebar ? 0 : ceil(subtitleLabel.font.lineHeight)
        let blockH = sidebar ? titleH : (titleH + 2 + detailH)
        let topY = (ph - blockH) / 2

        let timeW = ceil(timeLabel.sizeThatFits(CGSize(width: 110, height: titleH)).width)
        timeLabel.frame = CGRect(x: rightLimit - timeW, y: topY + (titleH - ceil(timeLabel.font.lineHeight)) / 2, width: timeW, height: ceil(timeLabel.font.lineHeight))
        var trailingX = timeLabel.frame.minX - RiffetMetrics.floatingGap

        if !unreadDot.isHidden {
            let d: CGFloat = sidebar ? 6 : RiffetMetrics.floatingGap
            unreadDot.frame = CGRect(x: trailingX - d, y: topY + (titleH - d) / 2, width: d, height: d)
            trailingX = unreadDot.frame.minX - RiffetMetrics.floatingGap
        }
        let detailY = topY + titleH + 2
        var detailEnd = rightLimit
        if !serverBadgeLabel.isHidden {
            let end = sidebar ? trailingX : rightLimit
            let height = sidebar ? titleH : detailH
            let width = min(max(0, end - textX) / 2, ceil(serverBadgeLabel.intrinsicContentSize.width))
            serverBadgeLabel.frame = CGRect(x: end - width, y: sidebar ? topY : detailY, width: width, height: height)
            if sidebar { trailingX = serverBadgeLabel.frame.minX - padX }
            else { detailEnd = serverBadgeLabel.frame.minX - padX }
        }
        titleLabel.frame = CGRect(x: textX, y: topY, width: max(0, trailingX - textX), height: titleH)
        if !sidebar {
            subtitleLabel.frame = CGRect(x: textX, y: detailY, width: max(0, detailEnd - textX), height: detailH)
        }
    }

    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        let fitted = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        fitted.size = CGSize(width: layoutAttributes.size.width, height: cachedHeight)
        return fitted
    }
}
