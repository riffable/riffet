import AppKit
import SwiftUI
import RiffetKit

/// The sidebar's destinations by the ids `AppSettings.sidebarPinned` stores (`SIDEBAR_DESTINATIONS` in
/// `packages/contracts/src/settings.ts`). Ids this Mac does not offer keep their places and are skipped.
extension WorkbenchPage {
    /// The pages this Mac offers, in the catalog's order.
    static let destinations: [WorkbenchPage] = [.assistant, .tasks, .marks, .plugins, .extensions, .stats, .activity]

    private static let defaultPinned = ["assistant", "tasks", "automations"]

    /// The stored id: 自动化 is `automations` on every client.
    var destinationId: String { self == .tasks ? "automations" : rawValue }

    private static func page(forId id: String) -> WorkbenchPage? { destinations.first { $0.destinationId == id } }

    /// The pinned rows in the saved order, and the 更多 menu's pages in the catalog's.
    static func split(saved: [String]?) -> (pinned: [WorkbenchPage], more: [WorkbenchPage]) {
        let pinned = (saved ?? defaultPinned).compactMap(page(forId:))
        return (pinned, destinations.filter { !pinned.contains($0) })
    }

    /// [saved] with [page] pinned last or unpinned; ids this Mac does not offer keep their places.
    static func toggled(saved: [String]?, page: WorkbenchPage, pinned: Bool) -> [String] {
        let rest = (saved ?? defaultPinned).filter { $0 != page.destinationId }
        return pinned ? rest + [page.destinationId] : rest
    }

    /// [saved] with the pinned pages in the order of [shown] (destination ids); ids this Mac does not offer keep their places.
    static func reordered(saved: [String]?, shown: [String]) -> [String] {
        var queue = shown
        return (saved ?? defaultPinned).map { page(forId: $0) != nil && !queue.isEmpty ? queue.removeFirst() : $0 }
    }
}

/// A sidebar destination the Mac has no page for: its row opens the Web. Its id is the one
/// `AppSettings.sidebarPinned` stores, so a row the reader pinned in the Web stays a row here.
/// 任务看板 is not here: the Web hides it for a server without work items, which the Mac does not
/// read, so it is offered in the command palette only.
enum WebSidebarPage: String, CaseIterable {
    case council

    var title: String { String(localized: "模型协作") }
    var symbol: String { "bubble.left.and.bubble.right" }
    var webPage: WebPage { .council }
}

extension Workbench {
    /// The Web-only destinations, pinned as rows or under 更多 as the saved list says; none while no server is connected.
    var webSidebarDestinations: (pinned: [WebSidebarPage], more: [WebSidebarPage]) {
        guard WebHandoff.isAvailable(self) else { return ([], []) }
        let saved = settings?.sidebarPinned ?? ["assistant", "tasks", "automations"]
        let pinned = saved.compactMap { id in WebSidebarPage(rawValue: id) }
        return (pinned, WebSidebarPage.allCases.filter { !pinned.contains($0) })
    }

    /// [page]'s sidebar row is the open one: for the assistant, its conversation counts as the page.
    func shows(_ page: WorkbenchPage) -> Bool { page == .assistant ? onAssistantPage : self.page == page }

    /// With team members the 团队 group stands in for the 个人助理 row, as on the Web.
    var sidebarDestinations: (pinned: [WorkbenchPage], more: [WorkbenchPage]) {
        let split = WorkbenchPage.split(saved: settings?.sidebarPinned)
        guard showsTeamGroup else { return split }
        return (split.pinned.filter { $0 != .assistant }, split.more.filter { $0 != .assistant })
    }

    /// The 更多 row's menu: the unpinned pages, then 自定义侧栏. The chosen action runs after the menu closes.
    func popUpSidebarMore(_ anchor: MenuAnchor, openSettings: OpenSettingsAction) {
        let menu = NSMenu()
        menu.autoenablesItems = false
        var chosen: (() -> Void)?
        for page in sidebarDestinations.more {
            let item = MenuAction.item(page.title, symbol: page.symbol) { chosen = { self.show(page) } }
            item.state = self.shows(page) ? .on : .off
            menu.addItem(item)
        }
        for page in webSidebarDestinations.more {
            let item = MenuAction.item(page.title, symbol: page.symbol) { chosen = { WebHandoff.open(page.webPage, in: self) } }
            let title = NSMutableAttributedString(string: page.title + " ")
            let mark = NSTextAttachment()
            mark.image = NSImage.icon("arrow.up.right.square")
            title.append(NSAttributedString(attachment: mark))
            item.attributedTitle = title
            menu.addItem(item)
        }
        if menu.numberOfItems > 0 { menu.addItem(.separator()) }
        menu.addItem(MenuAction.item(String(localized: "自定义侧栏"), symbol: "slider.horizontal.3") {
            chosen = { SidebarFooterSupport.openSettings(openSettings, on: .sidebar) }
        })
        if anchor.popUp(menu) { chosen?() }
    }
}
