import AppKit
import RiffetKit

/// The bookmark belongs to the session's main lane. The local row key is only a viewport probe.
@MainActor
struct SessionReadingMenu {
    let workbench: Workbench
    let session: Session

    private var outline: SyncOutlineState? {
        guard let current = workbench.store.outline.value, current.sessionId == session.id else { return nil }
        return current
    }

    func append(to menu: NSMenu) {
        guard !workbench.showsCanvasPage, !workbench.showsTerminalPage,
              outline != nil || session.readingTurn != nil else { return }
        let owner = workbench.serverOf(session.id)
        let visit = RequestContext { workbench.store.openSession.value.epoch }
        let title = String(localized: "阅读位置")
        let parent = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        parent.image = NSImage.icon("bookmark", accessibilityDescription: nil)
        let submenu = NSMenu(title: title)
        submenu.autoenablesItems = false
        func option(_ label: String, _ action: @escaping () -> Void) {
            submenu.addItem(MenuAction.item(label) {
                guard visit.isCurrent, workbench.selected?.id == session.id,
                      workbench.serverOf(session.id) == owner else { return }
                guard workbench.selected?.readingTurn == session.readingTurn else {
                    workbench.actionToast = .error(String(localized: "阅读位置已更改，请重新打开菜单。"))
                    return
                }
                action()
            })
        }
        if let saved = session.readingTurn {
            option(String(localized: "继续阅读")) {
                guard let turn = outline?.turns.first(where: { $0.turn == saved }) else {
                    workbench.actionToast = .error(String(localized: "当前目录中找不到保存的轮次。"))
                    return
                }
                workbench.focus = TranscriptFocus(sessionId: session.id, sequence: turn.startPos, readingTurn: turn.turn)
            }
        }
        option(String(localized: "记住当前轮次")) {
            guard let key = workbench.readingKey(),
                  let turn = workbench.grouping?.items.first(where: { $0.key == key })?.event.turn,
                  !turn.isEmpty, outline?.turns.contains(where: { $0.turn == turn }) == true else {
                workbench.actionToast = .error(String(localized: "当前轮次不在会话目录中。"))
                return
            }
            save(turn, owner: owner, visit: visit)
        }
        if session.readingTurn != nil {
            option(String(localized: "清除阅读位置")) { save("", owner: owner, visit: visit) }
        }
        parent.submenu = submenu
        parent.isEnabled = !workbench.sessionMenuWrites.contains(session.id) && workbench.isObjectServerAvailable(session.id)
        menu.addItem(parent)
    }

    private func save(_ turn: String, owner: String, visit: RequestContext) {
        guard workbench.sessionMenuWrites.insert(session.id).inserted else { return }
        Task {
            defer { workbench.sessionMenuWrites.remove(session.id) }
            @MainActor func current() -> Bool {
                visit.isCurrent && workbench.selected?.id == session.id && workbench.serverOf(session.id) == owner
            }
            guard current() else { return }
            do {
                let updated = try await workbench.updateThrowing(session, readingTurn: turn)
                guard current() else { return }
                guard updated.id == session.id, (updated.readingTurn ?? "") == turn else {
                    workbench.actionToast = .error(String(localized: "服务器未确认阅读位置，请检查服务器版本。"))
                    return
                }
                workbench.actionToast = .success(turn.isEmpty ? String(localized: "已清除阅读位置")
                    : String(localized: "已记住当前轮次，可跨设备继续阅读。"))
            } catch {
                if current() { workbench.actionToast = .error(error.riffetMessage) }
            }
        }
    }
}
