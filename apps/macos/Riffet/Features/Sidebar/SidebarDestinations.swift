import AppKit
import SwiftUI
import RiffetKit

/// Use the server's ids for both native and Web rows. Only the destination knows
/// that the native page named .tasks is actually the automations page.
enum SidebarDestination: Hashable {
    case native(WorkbenchPage)
    case board
    case council

    var destinationId: String {
        switch self {
        case .native(let page): page == .tasks ? "automations" : page.rawValue
        case .board: "tasks"
        case .council: "council"
        }
    }

    var title: String {
        switch self {
        case .native(let page): page.title
        case .board: String(localized: "任务看板")
        case .council: String(localized: "模型协作")
        }
    }

    var symbol: String {
        switch self {
        case .native(let page): page.symbol
        case .board: "checklist"
        case .council: "bubble.left.and.bubble.right"
        }
    }

    @MainActor func externalPage(in workbench: Workbench) -> WebPage? {
        if workbench.sidebar.includesEntry { return webPage }
        guard case let .native(page) = self else { return webPage }
        switch page {
        case .tasks: return .automations
        case .plugins: return .plugins()
        case .extensions: return .extensions
        case .stats: return .stats
        case .marks: return .marks
        case .activity, .assistant: return nil
        }
    }

    var webPage: WebPage? {
        switch self {
        case .native: nil
        case .board: .tasks
        case .council: .council
        }
    }
}

extension WorkbenchPage {
    static let destinations: [WorkbenchPage] = [.tasks, .marks, .plugins, .extensions, .stats, .activity]
}

struct SidebarDestinations {
    let pinned: [SidebarDestination]
    let more: [SidebarDestination]
    private let saved: [String]

    init(saved: [String]?, web: Bool, board: Bool) {
        var pages: [SidebarDestination] = []
        if web && board { pages.append(.board) }
        for page in WorkbenchPage.destinations {
            pages.append(.native(page))
            if web && page == .tasks { pages.append(.council) }
        }
        let ids = saved ?? ["collaborations", "tasks", "plugins"]
        self.saved = ids
        pinned = ids.compactMap { id in pages.first { $0.destinationId == id } }
        more = pages.filter { !ids.contains($0.destinationId) }
    }

    func toggled(_ page: SidebarDestination, pinned: Bool) -> [String] {
        let rest = saved.filter { $0 != page.destinationId }
        return pinned ? rest + [page.destinationId] : rest
    }

    /// An unsupported id still occupies its original slot in the shared preference.
    func reordered(_ shown: [String]) -> [String] {
        let visible = Set(pinned.map(\.destinationId))
        guard Set(shown) == visible, shown.count == pinned.count else { return saved }
        var order = shown.makeIterator()
        return saved.map { visible.contains($0) ? order.next() ?? $0 : $0 }
    }
}

extension Workbench {
    func openSidebarPage(_ page: WebPage) {
        if let peer = sidebar.scopedServerId, !peer.isEmpty { WebHandoff.open(page, on: peer, in: self) }
        else { WebHandoff.open(page, in: self) }
    }

    func shows(_ page: WorkbenchPage) -> Bool { self.page == page }

    func sidebarDestinations(pending: [String]? = nil) -> SidebarDestinations {
        SidebarDestinations(saved: pending ?? settings?.sidebarPinned, web: WebHandoff.isAvailable(self), board: hasTaskBoard || !sidebar.includesEntry)
    }

    /// The 更多 row's menu: the unpinned pages, then 自定义侧栏. The chosen action runs after the menu closes.
    func popUpSidebarMore(_ anchor: MenuAnchor, openSettings: OpenSettingsAction) {
        let menu = NSMenu()
        menu.autoenablesItems = false
        var chosen: (() -> Void)?
        for destination in sidebarDestinations().more {
            let item = MenuAction.item(destination.title, symbol: destination.symbol) {
                chosen = {
                    if let web = destination.externalPage(in: self) { self.openSidebarPage(web) }
                    else if case let .native(page) = destination { self.show(page) }
                }
            }
            if destination.externalPage(in: self) == nil, case let .native(page) = destination { item.state = shows(page) ? .on : .off }
            menu.addItem(item)
        }
        if menu.numberOfItems > 0 { menu.addItem(.separator()) }
        menu.addItem(MenuAction.item(String(localized: "自定义侧栏"), symbol: "slider.horizontal.3") {
            chosen = { SidebarFooterSupport.openSettings(openSettings, on: .sidebar) }
        })
        if anchor.popUp(menu) { chosen?() }
    }
}
