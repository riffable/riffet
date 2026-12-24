import SwiftUI
import RiffetKit

/// A workbench command the palette lists (`SearchDialog`): ⌘K mixes them under the matching
/// conversations, ⇧⌘P (or a query starting with `>`) lists only them.
struct PaletteCommand: Identifiable {
    let id: String
    let title: String
    /// The menu shortcut, a settings page's summary, or the folder for a project's new conversation.
    let detail: String
    let symbol: String
    /// The command opens the Web rather than something in this window.
    var external = false
    let run: () -> Void

    /// The query (without the `>`) matches the title or the detail.
    func matches(_ needle: String) -> Bool {
        needle.isEmpty || "\(title) \(detail)".lowercased().contains(needle.lowercased())
    }

    @MainActor
    static func all(workbench: Workbench, openSettings: OpenSettingsAction) -> [PaletteCommand] {
        var result: [PaletteCommand] = [
            PaletteCommand(id: "new", title: String(localized: "新会话"), detail: "⌘N", symbol: "square.and.pencil") { workbench.newSessionToWrite(focus: false) },
            PaletteCommand(id: "stats", title: String(localized: "打开统计"), detail: "⇧⌘U", symbol: "chart.bar") { workbench.show(.stats) },
            PaletteCommand(id: "tasks", title: String(localized: "打开自动化"), detail: "⇧⌘J", symbol: "clock") { workbench.show(.tasks) },
            PaletteCommand(id: "plugins", title: String(localized: "管理插件"), detail: "", symbol: WorkbenchPage.plugins.symbol) { workbench.show(.plugins) },
            PaletteCommand(id: "extensions", title: String(localized: "打开扩展管理"), detail: "⇧⌘E", symbol: WorkbenchPage.extensions.symbol) { workbench.show(.extensions) },
            PaletteCommand(id: "marks", title: String(localized: "打开收藏夹"), detail: "⇧⌘L", symbol: "bookmark") { workbench.show(.marks) },
            PaletteCommand(id: "activity", title: String(localized: "打开活动"), detail: "", symbol: WorkbenchPage.activity.symbol) { workbench.page = .activity },
            PaletteCommand(id: "sidebar", title: String(localized: "收起/展开侧栏"), detail: "⌘B", symbol: "sidebar.left") {
                NotificationCenter.default.post(name: .riffetToggleSidebar, object: workbench)
            },
            PaletteCommand(id: "terminal", title: String(localized: "打开终端"), detail: "⌃`", symbol: "terminal") {
                Task { await workbench.terminalDock.openShell() }
            },
            PaletteCommand(id: "refresh", title: String(localized: "刷新列表"), detail: "⌘R", symbol: "arrow.clockwise") { workbench.refresh() },
            PaletteCommand(id: "settings", title: String(localized: "打开设置"), detail: "⌘,", symbol: "gearshape") { openSettings() },
        ]
        if let session = workbench.selected, !workbench.showingHome,
           ConversationState(workbench: workbench, session: session, catalog: workbench.catalogs.cached(for: session)).supportsTerminal {
            result.insert(PaletteCommand(id: "terminal-view", title: workbench.showsTerminalPage ? String(localized: "切换对话视图") : String(localized: "切换终端视图"), detail: "⇧⌘T", symbol: "rectangle.on.rectangle") {
                workbench.toggleTerminalPage()
            }, at: 7)
        }
        if workbench.selected != nil, !workbench.showingHome, workbench.canvasAvailable {
            result.insert(PaletteCommand(id: "canvas-view", title: workbench.showsCanvasPage ? String(localized: "切换对话视图") : String(localized: "切换画布视图"), detail: "", symbol: "point.3.connected.trianglepath.dotted") {
                workbench.toggleCanvasPage()
            }, at: min(7, result.count))
        }
        if let session = workbench.selected, workbench.page == nil, !workbench.showingHome,
           !workbench.quickChatContext, !workbench.isAssistantSession(session),
           let project = workbench.project(session.projectId) {
            if workbench.workflowSession.activeSessionId == session.id {
                result.append(PaletteCommand(id: "workflows", title: String(localized: "工作流"), detail: project.name, symbol: "square.stack.3d.up") {
                    guard workbench.selected?.id == session.id, workbench.workflowSession.activeSessionId == session.id else { return }
                    workbench.workflowSession.showingWorkflows = true
                })
            }
            if workbench.isRemoteSession(session), WebHandoff.isAvailable(workbench) {
                result.append(PaletteCommand(id: "web:server-settings", title: String(localized: "服务器设置"),
                                             detail: workbench.serverBadge(session.id)?.label ?? "", symbol: "gearshape", external: true) {
                    guard workbench.selected?.id == session.id, workbench.isRemoteSession(session) else { return }
                    WebHandoff.open(.settings(), for: session, in: workbench)
                })
            }
        }
        for command in workbench.pluginCommandList {
            result.append(PaletteCommand(id: "plugin:\(command.id)", title: command.title, detail: command.pluginTitle, symbol: "puzzlepiece.extension") {
                workbench.pluginCommands.run(command, in: workbench)
            })
        }
        for section in SettingsSection.navigable {
            result.append(PaletteCommand(id: "settings:\(section.rawValue)", title: String(localized: "设置：\(section.title)"), detail: section.summary, symbol: section.symbol) {
                UserDefaults.standard.set(section.rawValue, forKey: PreferenceKey.settingsSection)
                openSettings()
            })
        }
        if WebHandoff.isAvailable(workbench) {
            if workbench.hasTaskBoard || !workbench.sidebar.includesEntry {
                result.append(PaletteCommand(id: "web:tasks", title: String(localized: "任务看板"), detail: "", symbol: "checklist", external: true) {
                    workbench.openSidebarPage(.tasks)
                })
            }
            result.append(PaletteCommand(id: "web:council", title: String(localized: "模型协作"), detail: "", symbol: SidebarDestination.council.symbol, external: true) {
                workbench.openSidebarPage(.council)
            })
            for row in WebSettingsRow.all {
                result.append(PaletteCommand(id: "web:settings:\(row.section)", title: String(localized: "设置：\(row.title)"), detail: "", symbol: row.symbol, external: true) {
                    WebHandoff.open(.settings(section: row.section), in: workbench)
                })
            }
        }
        for project in workbench.projects {
            result.append(PaletteCommand(id: "project:\(project.id)", title: String(localized: "在 \(project.name) 中新建会话"), detail: project.cwd, symbol: "folder") {
                workbench.showHome(projectId: project.id)
            })
        }
        return result
    }
}
