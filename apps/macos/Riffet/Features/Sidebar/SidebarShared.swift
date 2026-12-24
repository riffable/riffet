import AppKit
import SwiftUI
import RiffetKit

// What the sidebar (`CustomSidebar`) and the quick chat history share: the row menu,
// the project menu and its dialogs, the dialogs of the list, the filter menu, and the footer's menu
// and status wording. Neither owns a copy.


/// A conversation row's context menu; a quick chat keeps only the actions that apply to one.
struct SessionRowMenuItems: View {
    let session: Session
    let menu: SessionRowMenu
    var quickChat = false

    var body: some View {
        if quickChat {
            Button(session.pinnedAt == nil ? "置顶" : "取消置顶", action: menu.togglePin)
            Button("重命名…", action: menu.rename)
            Divider()
            Button(session.archivedAt == nil ? "归档" : "取消归档", action: menu.toggleArchive)
            if let delete = menu.delete { Button("删除…", role: .destructive, action: delete).disabled(!menu.deleteEnabled) }
        } else {
            Button("在新窗口中打开", action: menu.openInWindow)
            if let compare = menu.compare { Button("在右侧打开", action: compare) }
            Divider()
            Button(session.pinnedAt == nil ? "置顶" : "取消置顶", action: menu.togglePin)
            Button("重命名…", action: menu.rename)
            if let editTags = menu.editTags { Button("编辑标签…", action: editTags) }
            menu.taskMenu
            if let tabs = menu.tabs, session.archivedAt == nil {
                if tabs.isKept(session.id) {
                    Button("移出标签栏") { tabs.close(session.id) }
                } else {
                    Button("加入标签栏") { tabs.add(session.id) }
                }
            }
            Divider()
            if let reveal = menu.reveal { Button("在 Finder 中显示项目", action: reveal) }
            Button("复制会话 ID") { copyToPasteboard(session.nativeSessionId ?? session.id) }
            Divider()
            Button(session.archivedAt == nil ? "归档" : "取消归档", action: menu.toggleArchive)
            if let delete = menu.delete { Button("删除…", role: .destructive, action: delete).disabled(!menu.deleteEnabled) }
        }
    }
}

extension Workbench {
    /// [session]'s row is drawn selected. A page covers the conversation, so its row is the selected
    /// one, not the conversation's.
    func sidebarRowSelected(_ session: Session) -> Bool {
        sidebar.picked.map { $0 == session.id }
            ?? (page == nil && attemptGroupSelection == nil && !showingHome && selected?.id == session.id)
    }

    /// The actions of a row's context menu; the sidebar's dialogs take [rename] and [editTags].
    func sidebarRowMenu(for session: Session, rename: @escaping () -> Void, editTags: @escaping () -> Void) -> SessionRowMenu {
        let cwd = isOnThisMac(session.projectId) ? project(session.projectId)?.cwd : nil
        return SessionRowMenu(
            togglePin: { Task { await self.update(session, pinned: session.pinnedAt == nil) } },
            rename: rename,
            editTags: editTags,
            reveal: cwd.map { path in { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) } },
            toggleArchive: { Task { await self.update(session, archived: session.archivedAt == nil) } },
            openInWindow: { WindowRouter.shared.openConversation(session.id) },
            delete: list.canDeleteSessions ? { Task { await self.requestDeletion(session) } } : nil,
            deleteEnabled: deletionLoading == nil,
            tabs: SessionTabsPreferences.shared.active ? SessionTabs.model(for: baseURL) : nil,
            taskMenu: SessionTaskMenu(workbench: self, session: session),
            compare: comparisonAction(for: session)
        )
    }
}

private struct SessionRowHover: ViewModifier {
    let box: HoverAnchorBox
    let info: () -> SessionHoverInfo
    let hover: (Bool) -> Void
    @Environment(\.palette) private var palette

    func body(content: Content) -> some View {
        content
            .background(HoverAnchor(box: box))
            .onHover { hovering in
                hover(hovering)
                if hovering, let anchor = box.view {
                    SessionHoverCardController.shared.schedule(info: info(), palette: palette, anchor: anchor)
                } else {
                    SessionHoverCardController.shared.hide(anchor: box.view)
                }
            }
            .onDisappear { SessionHoverCardController.shared.hide(anchor: box.view) }
    }
}

extension View {
    /// The row's hover card, shown over [box]'s view while the pointer is on it; [hover] is told of
    /// the pointer entering and leaving.
    func sessionRowHover(box: HoverAnchorBox, info: @escaping () -> SessionHoverInfo, hover: @escaping (Bool) -> Void) -> some View {
        modifier(SessionRowHover(box: box, info: info, hover: hover))
    }
}

private struct ProjectActions: ViewModifier {
    let workbench: Workbench
    let project: Project
    let favorites: FolderFavoritesModel
    @State private var renaming = false
    @State private var name = ""
    @State private var tagging = false
    @State private var deleting = false
    @State private var error: String?

    func body(content: Content) -> some View {
        content
            .contextMenu {
                if project.isTaskWorkspace {
                    Button("新建任务") { workbench.selectHomeProject(nil); workbench.showHome() }
                } else {
                    Button("在 \(project.name) 中新建会话") { workbench.showHome(projectId: project.id) }
                    if !project.isSystemProject {
                        Button(project.pinnedAt == nil ? "置顶项目" : "取消置顶") {
                            Task { error = await workbench.updateProject(project, pinned: project.pinnedAt == nil) }
                        }
                    }
                    Divider()
                    Button("重命名…") { name = project.name; renaming = true }
                    Button("编辑标签…") { tagging = true }
                    if workbench.isOnThisMac(project.id) {
                        Divider()
                        Button("在 Finder 中显示") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: project.cwd)]) }
                        Button("在编辑器中打开") { EditorLauncher.open(path: project.cwd, line: nil) }
                    }
                    Button("复制路径") { copyToPasteboard(project.cwd) }
                    if !workbench.isRemoteProject(project) {
                        Button(favorites.favorite(at: project.cwd) == nil ? "收藏此文件夹" : "取消收藏此文件夹") { Task { await favorites.toggle(project.cwd) } }
                    }
                    Divider()
                    Button(project.archivedAt == nil ? "归档项目" : "恢复项目") {
                        Task { error = await workbench.updateProject(project, archived: project.archivedAt == nil) }
                    }
                    Button("删除项目…", role: .destructive) { deleting = true }
                }
            }
            .renameProjectSheet(workbench: workbench, project: project, presented: $renaming, text: $name)
            .confirmSheet(
                Text("从 Riffet 移除「\(project.name)」？"), isPresented: $deleting,
                message: Text("只会从 Riffet 中移除这个项目和它的会话记录，磁盘上的目录与文件不会被删除。"),
                action: SheetAction("删除项目", kind: .danger) { Task { error = await workbench.deleteProject(project) } }
            )
            .sheet(isPresented: $tagging) {
                TagEditor(title: String(localized: "编辑项目标签"), tags: project.tags ?? [], suggestions: Array(Set(workbench.projectList.flatMap { $0.tags ?? [] })).sorted()) { tags in
                    await workbench.updateProject(project, tags: tags)
                }
            }
            .noticeSheet("操作失败", message: $error)
    }
}

extension View {
    /// A project row's context menu and the dialogs its items open.
    func projectActions(workbench: Workbench, project: Project, favorites: FolderFavoritesModel) -> some View {
        modifier(ProjectActions(workbench: workbench, project: project, favorites: favorites))
    }
}

private struct SidebarDialogs: ViewModifier {
    let workbench: Workbench
    @Binding var renaming: Session?
    @Binding var renameText: String
    @Binding var tagging: Session?
    @Binding var browsing: String?
    @Binding var addError: String?

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: Binding(get: { browsing != nil }, set: { if !$0 { browsing = nil } })) {
                if let target = browsing {
                    DirectoryBrowser(workbench: workbench, serverId: target) { path in
                        Task { await SidebarProjects.open(path, workbench: workbench, serverId: target, error: $addError) }
                    }
                }
            }
            .sheet(isPresented: Binding(get: { tagging != nil }, set: { if !$0 { tagging = nil } })) {
                if let session = tagging {
                    TagEditor(title: String(localized: "编辑会话标签"), tags: session.tags, suggestions: workbench.sessionTags) { tags in
                        _ = try await workbench.updateThrowing(session, tags: tags)
                        return nil
                    }
                }
            }
            .noticeSheet("无法添加项目", message: $addError)
            .renameSessionSheet(workbench: workbench, session: renaming,
                presented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), text: $renameText)
    }
}

extension View {
    /// The list's own dialogs: renaming and tagging a conversation, browsing for a project folder,
    /// and the failure of adding one. The sidebar holds the state; its rows and menus set it.
    func sidebarDialogs(
        workbench: Workbench, renaming: Binding<Session?>, renameText: Binding<String>,
        tagging: Binding<Session?>, browsing: Binding<String?>, addError: Binding<String?>
    ) -> some View {
        modifier(SidebarDialogs(workbench: workbench, renaming: renaming, renameText: renameText, tagging: tagging, browsing: browsing, addError: addError))
    }
}

@MainActor
enum SidebarProjects {
    /// Asks for a folder (this Mac's panel, or the server's browser sheet) and opens it as a project.
    static func add(workbench: Workbench, browsing: Binding<String?>, error: Binding<String?>) {
        let target = workbench.sidebar.peerServers.first { $0.id == workbench.sidebar.serverFilter }?.id ?? ""
        guard target.isEmpty && workbench.local else { browsing.wrappedValue = target; return }
        // Leave the menu action before asking AppKit to attach a sheet.
        Task {
            guard let url = await DirectoryPanel.choose(prompt: String(localized: "添加项目")) else { return }
            await open(url.path, workbench: workbench, error: error)
        }
    }

    static func open(_ path: String, workbench: Workbench, serverId: String = "", error failure: Binding<String?>) async {
        do {
            let project = try await workbench.openDirectory(path, serverId: serverId)
            workbench.showHome(projectId: project.id)
        } catch is CancellationError {
            return
        } catch {
            failure.wrappedValue = error.riffetMessage
        }
    }
}

/// The menu of arrangement, archive, unread, active and tag filters, and mark all as seen.
@MainActor
enum SidebarFilterMenu {
    static func make(workbench: Workbench, onAddProject: (() -> Void)? = nil) -> NSMenu {
        let menu = NSMenu()
        func add(_ title: String, on: Bool, _ action: @escaping () -> Void) {
            let item = MenuAction.item(title, action)
            item.state = on ? .on : .off
            menu.addItem(item)
        }
        menu.addItem(.sectionHeader(title: String(localized: "排列方式")))
        add(String(localized: "按项目分组"), on: workbench.sidebar.layout == "PROJECT") { workbench.sidebar.choose(layout: "PROJECT") }
        add(String(localized: "按时间平铺"), on: workbench.sidebar.layout == "TIME") { workbench.sidebar.choose(layout: "TIME") }
        menu.addItem(.separator())
        if workbench.sidebar.tabsShown {
            menu.addItem(.sectionHeader(title: String(localized: "排序")))
            add(String(localized: "最近活动"), on: !workbench.sidebar.pinsInTabOrder) { workbench.sidebar.pinsInTabOrder = false }
            add(String(localized: "按标签页顺序"), on: workbench.sidebar.pinsInTabOrder) { workbench.sidebar.pinsInTabOrder = true }
            menu.addItem(.separator())
        }
        add(String(localized: "显示已归档"), on: workbench.sidebar.showArchived) { workbench.sidebar.showArchived.toggle() }
        add(String(localized: "只看未读"), on: workbench.sidebar.unreadOnly) { workbench.sidebar.unreadOnly.toggle() }
        add(String(localized: "仅进行中"), on: workbench.sidebar.activeOnly) { workbench.sidebar.activeOnly.toggle() }
        menu.addItem(MenuAction.item(String(localized: "全部标为已读")) { Task { await workbench.sidebar.markScopeSeen() } })
        let peers = workbench.sidebar.peerServers
        if !peers.isEmpty {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: String(localized: "服务器范围")))
            add(String(localized: "本机与本机发起"), on: workbench.sidebar.serverFilter == "relevant") { workbench.sidebar.serverFilter = "relevant" }
            add(String(localized: "全部服务器"), on: workbench.sidebar.serverFilter == "all") { workbench.sidebar.serverFilter = "all" }
            add(String(localized: "仅本机"), on: workbench.sidebar.serverFilter == "local") { workbench.sidebar.serverFilter = "local" }
            for peer in peers {
                add(peer.name, on: workbench.sidebar.serverFilter == peer.id) { workbench.sidebar.serverFilter = peer.id }
            }
        }
        let tags = workbench.sidebar.availableTags
        if !tags.isEmpty {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: String(localized: "按标签筛选")))
            add(String(localized: "全部"), on: workbench.sidebar.tag.isEmpty) { workbench.sidebar.tag = "" }
            for tag in tags {
                add(tag, on: workbench.sidebar.tag == tag) { workbench.sidebar.tag = tag }
            }
        }
        if workbench.sidebar.layout == "TIME", let onAddProject {
            menu.addItem(.separator())
            menu.addItem(MenuAction.item(String(localized: "添加项目…"), onAddProject))
        }
        return menu
    }
}

/// The sidebar footer's server status and personal menu.
@MainActor
enum SidebarFooterSupport {
    /// The list is a saved copy or failed to load. A window without a server has no list to be unhealthy.
    static func unhealthy(_ workbench: Workbench) -> Bool { workbench.connected && workbench.list.cachedAt != nil || workbench.list.error != nil }

    static func hostName(_ workbench: Workbench) -> String {
        workbench.local ? String(localized: "本机") : (workbench.baseURL.host() ?? String(localized: "远程"))
    }

    static func statusText(_ workbench: Workbench) -> String {
        if let cached = workbench.list.cachedAt {
            let minutes = max(0, (Int64(workbench.minute.timeIntervalSince1970 * 1000) - cached.int64Value) / 60_000)
            return String(localized: "离线 · 显示 \(minutes) 分钟前保存的列表")
        }
        return hostName(workbench)
    }

    static func settingsHelp(_ workbench: Workbench) -> String {
        let base = String(localized: "设置 (⌘,)")
        guard let notice = workbench.backendNotice else { return base }
        return [notice.label, notice.detail].compactMap { $0 }.joined(separator: "\n")
    }

    static func menuHelp(_ workbench: Workbench) -> String {
        let name = String(localized: "个人资料与更多")
        if unhealthy(workbench) { return [name, statusText(workbench)].joined(separator: "\n") }
        guard let notice = workbench.backendNotice else { return name }
        return [name, notice.label, notice.detail].compactMap { $0 }.joined(separator: "\n")
    }

    static func openSettings(_ open: OpenSettingsAction, on section: SettingsSection) {
        UserDefaults.standard.set(section.rawValue, forKey: PreferenceKey.settingsSection)
        open()
    }

    /// Identity, then appearance and settings. Chosen actions run after dismissal.
    static func popUp(_ anchor: MenuAnchor, scheme: ColorScheme, workbench: Workbench, openSettings: OpenSettingsAction) {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.minimumWidth = Space.xxl * 8
        var chosen: (() -> Void)?
        func item(_ title: String, _ symbol: String?, on: Bool = false, _ action: @escaping () -> Void) -> NSMenuItem {
            let item = MenuAction.item(title) { chosen = action }
            if let symbol { item.image = NSImage.icon(symbol, accessibilityDescription: nil) }
            item.state = on ? .on : .off
            return item
        }
        let ownerName = workbench.owner?.name.flatMap { $0.isEmpty ? nil : $0 }
        let profile = item(ownerName ?? String(localized: "个人资料"), "person.crop.circle") {
            Self.openSettings(openSettings, on: .profile)
        }
        if ownerName != nil { profile.subtitle = String(localized: "个人资料") }
        let renderer = ImageRenderer(content: OwnerAvatar(workbench: workbench, size: Space.xxl + Space.xs).environment(\.palette, ThemeStore.shared.palette))
        renderer.scale = anchor.view?.window?.backingScaleFactor ?? 2
        if let image = renderer.cgImage { profile.image = NSImage(cgImage: image, size: NSSize(width: Space.xxl + Space.xs, height: Space.xxl + Space.xs)) }
        menu.addItem(profile)
        menu.addItem(.separator())
        let prefs = DisplayPreferences.shared
        let theme = ThemeStore.shared
        let appearance = NSMenu()
        appearance.autoenablesItems = false
        for (id, title, symbol) in [("system", String(localized: "跟随系统"), "circle.lefthalf.filled"), ("light", String(localized: "浅色"), "sun.max"), ("dark", String(localized: "深色"), "moon")] {
            appearance.addItem(item(title, symbol, on: prefs.appearance == id) { prefs.appearance = id })
        }
        appearance.addItem(.separator())
        for entry in theme.choices {
            let themeItem = item(entry.name, nil, on: theme.entry.id == entry.id) { theme.choose(entry) }
            themeItem.image = AppearanceMenuItems.swatch(scheme == .dark ? entry.values.dark : entry.values.light)
            appearance.addItem(themeItem)
        }
        appearance.addItem(.separator())
        appearance.addItem(item(String(localized: "自定义主题"), "paintpalette") {
            Self.openSettings(openSettings, on: .appearance)
        })
        let appearanceItem = NSMenuItem(title: String(localized: "外观"), action: nil, keyEquivalent: "")
        appearanceItem.image = NSImage.icon("paintpalette", accessibilityDescription: nil)
        appearanceItem.submenu = appearance
        menu.addItem(appearanceItem)
        let settings = item(String(localized: "设置"), "gearshape") { openSettings() }
        settings.keyEquivalent = ","
        settings.keyEquivalentModifierMask = .command
        if let notice = workbench.backendNotice {
            settings.subtitle = notice.label
            // design-rules: allow a menu item can only show the system tooltip
            settings.toolTip = notice.detail
        }
        menu.addItem(settings)
        if workbench.connected, !workbench.local || unhealthy(workbench) {
            menu.addItem(.separator())
            let connection = NSMenu()
            connection.autoenablesItems = false
            connection.addItem(.sectionHeader(title: workbench.baseURL.absoluteString))
            connection.addItem(item(String(localized: "复制地址"), "doc.on.doc") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(workbench.baseURL.absoluteString, forType: .string)
            })
            let host = NSMenuItem(title: hostName(workbench), action: nil, keyEquivalent: "")
            host.image = NSImage.icon(workbench.local ? "laptopcomputer" : "server.rack", accessibilityDescription: nil)
            host.submenu = connection
            if unhealthy(workbench) { host.subtitle = statusText(workbench) }
            // design-rules: allow a menu item can only show the system tooltip
            host.toolTip = workbench.baseURL.absoluteString
            menu.addItem(host)
        }
        // A pick inside the 外观 submenu may not count as the menu's own selection; `chosen` is only ever set by a pick.
        _ = anchor.popUp(menu, aboveAnchor: true)
        chosen?()
    }
}
