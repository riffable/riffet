import AppKit
import SwiftUI
import RiffetKit

/// Right clicks on sidebar rows and tabs, and the conversation's More menu, refer to the
/// session under the pointer. A different conversation may be open in the workbench.
@MainActor
struct SessionTaskMenu: View {
    let workbench: Workbench
    let session: Session

    private static let statuses = ["todo", "doing", "review", "done", "watching", "cancelled"]

    private enum Action {
        case convert
        case status(WorkItemSummary)
        case listed(Bool)

        var title: String {
            switch self {
            case .convert: String(localized: "转为任务")
            case .status: String(localized: "修改状态")
            case .listed(let listed): listed ? String(localized: "加入会话列表") : String(localized: "移出会话列表")
            }
        }

        var symbol: String {
            switch self {
            case .convert, .status: "checklist"
            case .listed(let listed): listed ? "list.bullet" : "eye.slash"
            }
        }
    }

    private var actions: [Action] {
        guard session.backendId != .chat, session.agentID != AgentDirectory.quickChat else { return [] }
        var result: [Action] = []
        if let task = workbench.task(for: session) {
            result.append(.status(task))
        } else if session.workItemId == nil,
                  workbench.listStore.supportsWorkItems(serverId: workbench.serverOf(session.id)),
                  session.origin?.kind != "assistant", session.origin?.channel?.audience != "public" {
            let member = session.agentMemberId ?? workbench.project(session.projectId)?.agentMemberId
            if member == nil ? !workbench.isAssistantSession(session) : !workbench.isRemoteSession(session) {
                result.append(.convert)
            }
        }
        if SidebarModelKt.canToggleCallListed(session: session, list: workbench.list) {
            result.append(.listed(session.listed?.boolValue != true))
        }
        return result
    }

    private var enabled: Bool {
        workbench.isObjectServerAvailable(session.id)
            && !workbench.sessionMenuWrites.contains(session.workItemId ?? session.id)
    }

    var body: some View {
        let owner = workbench.serverOf(session.id)
        ForEach(actions, id: \.title) { action in
            if case .status(let task) = action {
                Menu(action.title) {
                    ForEach(Self.statuses, id: \.self) { status in
                        if status == "watching" { Divider() }
                        Toggle(WorkItemStatusIcon.label(status), isOn: Binding(
                            get: { status == task.status },
                            set: { if $0 { perform(action, owner: owner, status: status) } }
                        ))
                    }
                }
                .disabled(!enabled)
            } else {
                Button(action.title) { perform(action, owner: owner) }.disabled(!enabled)
            }
        }
    }

    func append(to menu: NSMenu, icons: Bool = false) {
        let owner = workbench.serverOf(session.id)
        for action in actions {
            let item: NSMenuItem
            if case .status(let task) = action {
                item = NSMenuItem(title: action.title, action: nil, keyEquivalent: "")
                let submenu = NSMenu(title: action.title)
                submenu.autoenablesItems = false
                for status in Self.statuses {
                    if status == "watching" { submenu.addItem(.separator()) }
                    let option = MenuAction.item(WorkItemStatusIcon.label(status)) {
                        perform(action, owner: owner, status: status)
                    }
                    option.state = status == task.status ? .on : .off
                    submenu.addItem(option)
                }
                item.submenu = submenu
            } else {
                item = MenuAction.item(action.title) { perform(action, owner: owner) }
            }
            if icons { item.image = NSImage.icon(action.symbol, accessibilityDescription: nil) }
            item.isEnabled = enabled
            menu.addItem(item)
        }
    }

    private func perform(_ action: Action, owner: String, status: String? = nil) {
        let id = session.id
        let key = session.workItemId ?? id
        guard enabled, workbench.sessionMenuWrites.insert(key).inserted else { return }
        Task {
            defer { workbench.sessionMenuWrites.remove(key) }
            guard workbench.serverOf(id) == owner, workbench.isObjectServerAvailable(id),
                  let current = workbench.listedSession(id), current.workItemId == session.workItemId else { return }
            do {
                switch action {
                case .convert:
                    _ = try await workbench.store.convertSessionToWorkItem(id: id)
                    workbench.sessionMenuToast = .success(String(localized: "已转为任务"))
                case .status(let task):
                    guard let status, status != task.status, workbench.serverOf(task.id) == owner,
                          let latest = workbench.task(for: current), latest.status != status else { return }
                    _ = try await workbench.listStore.updateWorkItemStatus(id: task.id, status: status)
                case .listed(let listed):
                    guard SidebarModelKt.canToggleCallListed(session: current, list: workbench.list) else { return }
                    let updated = try await workbench.store.updateSession(id: id, body: DtosKt.sessionListedUpdate(listed: listed))
                    if workbench.role == .window { workbench.listStore.applySession(session: updated) }
                }
            } catch is CancellationError {
                return
            } catch {
                workbench.sessionMenuToast = .error(error.riffetMessage)
            }
        }
    }
}

extension Workbench {
    func task(for session: Session) -> WorkItemSummary? {
        guard let id = session.workItemId, serverOf(id) == serverOf(session.id) else { return nil }
        if listPresentation.list === list { return listPresentation.workItemOf(workItemId: id) }
        return list.workItems?.first { $0.id == id }
    }
}
