import Foundation
import RiffetKit

/// The project's shells, which are tabs of the side panel: which are running, opening one, ending one,
/// and the live connections behind the tabs. A shell has a tab only once it was opened there; one that
/// is running without a tab is listed on the new-tab page.
@MainActor
@Observable
final class TerminalDock {
    /// The workbench it belongs to, set once by it: the project and page the dock follows.
    @ObservationIgnored weak var workbench: Workbench?

    /// The project's running plain shells as last read from the server, newest last.
    private(set) var shells: [String: [TerminalInfo]] = [:]
    /// Every terminal the last read named, by ID: a tab ends only a terminal that is a plain shell.
    private(set) var terminals: [String: TerminalInfo] = [:]
    /// The terminal tab the panel opened by itself for an interaction the card cannot render, and what
    /// the panel was before it, to put back when the interaction clears.
    private(set) var automaticTab: AutomaticOpen?
    struct AutomaticOpen {
        var key: String
        var tab: InspectorTab
        var wasOpen: Bool
        var previous: InspectorTab
        /// The tab was already there; only the selection and the open state are put back.
        var existed: Bool
    }
    var automatic: Bool {
        get { automaticTab != nil }
        set { if !newValue { automaticTab = nil } }
    }
    /// The shell each project used last, for ⌃` to go back to.
    private var lastShells: [String: String] = [:]
    /// The terminal whose surface takes the keys next: set by an explicit request only.
    var focusTarget: String?
    private(set) var openingShell = false
    var error: String?
    /// The server could not end a shell the reader closed; its tab is back.
    var endError: String?
    /// A shell with a command running in it, whose tab was closed: awaiting the reader's word.
    var pendingEnd: PendingEnd?
    struct PendingEnd: Equatable {
        var id: String
        var projectId: String
        var panelKey: String
        var childProcesses: [String] = []
        var foregroundCommand: String?
        var listeningPorts: [String] = []

        var confirmMessage: String {
            var lines: [String] = [
                listeningPorts.isEmpty
                    ? String(localized: "正在运行的命令会被结束。")
                    : String(localized: "正在运行的进程和监听端口会关闭。")
            ]
            var details: [String] = []
            if !childProcesses.isEmpty {
                details.append(String(localized: "运行中的进程：\(childProcesses.joined(separator: ", "))"))
            } else if let foregroundCommand, !foregroundCommand.isEmpty {
                details.append(String(localized: "运行中的命令：\(foregroundCommand)"))
            }
            if !listeningPorts.isEmpty {
                details.append(String(localized: "监听端口：\(listeningPorts.joined(separator: ", "))"))
            }
            if !details.isEmpty {
                lines.append(details.joined(separator: "\n"))
            }
            return lines.joined(separator: "\n\n")
        }
    }
    @ObservationIgnored private var navigationRevision = 0
    /// Shells ended by this client whose list entry a read already in flight may still bring back.
    @ObservationIgnored private var ending: Set<String> = []
    /// Bounded LRU keep-alive pool of terminal controllers (`TERMINAL_BUDGET_KEEP_ALIVE_LIMIT`) so
    /// switching tabs or collapsing the panel preserves live sockets, scrollback, and selection.
    @ObservationIgnored private var controllers: [String: TerminalController] = [:]
    @ObservationIgnored private var controllerOrder: [String] = []

    func controller(for terminalId: String) -> TerminalController {
        if let existing = controllers[terminalId] {
            controllerOrder.removeAll { $0 == terminalId }
            controllerOrder.append(terminalId)
            return existing
        }
        let created = TerminalController()
        created.onInfoChanged = { [weak self] info in self?.applyUpdate(info) }
        controllers[terminalId] = created
        controllerOrder.append(terminalId)
        let limit = max(1, Int(BudgetsKt.TERMINAL_BUDGET_KEEP_ALIVE_LIMIT))
        var evicted: [TerminalController] = []
        while controllerOrder.count > limit {
            let evictedId = controllerOrder.removeFirst()
            if let removed = controllers.removeValue(forKey: evictedId) {
                evicted.append(removed)
            }
        }
        if !evicted.isEmpty {
            // Defer observable mutations out of SwiftUI `body` evaluation.
            DispatchQueue.main.async {
                for controller in evicted { controller.stop() }
            }
        }
        return created
    }

    /// The connection of a terminal that has one, without making one.
    func existingController(for terminalId: String) -> TerminalController? { controllers[terminalId] }

    func evictController(for terminalId: String) {
        controllerOrder.removeAll { $0 == terminalId }
        controllers.removeValue(forKey: terminalId)?.stop()
    }

    func stopAllControllers() {
        for controller in controllers.values { controller.stop() }
        controllers.removeAll()
        controllerOrder.removeAll()
    }

    // MARK: Shells

    func shells(of projectId: String) -> [TerminalInfo] { shells[projectId] ?? [] }

    /// Custom title wins; else the folder the shell is in, falling back to pane title / title.
    func name(of shell: TerminalInfo) -> String {
        let controller = existingController(for: shell.id)
        if let custom = (controller?.customTitle ?? shell.customTitle)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !custom.isEmpty {
            return custom
        }
        let folder = (controller?.cwd ?? shell.cwd).map { ($0 as NSString).standardizingPath }
            .map { ($0 as NSString).lastPathComponent }
        if let folder, !folder.isEmpty, folder != "/" { return folder }
        return [shell.paneTitle, shell.title].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty } ?? "Shell"
    }

    /// Merges a fresh `TerminalInfo` from the live socket or a `PATCH /api/terminals/:id` response so
    /// tab names, port badges, password lock and recording indicators stay current without polling.
    func applyUpdate(_ info: TerminalInfo) {
        guard !ending.contains(info.id) else { return }
        terminals[info.id] = info
        if var list = shells[info.projectId], let index = list.firstIndex(where: { $0.id == info.id }) {
            list[index] = info
            shells[info.projectId] = list
        }
    }

    /// A plain shell of a project: the only kind of terminal a tab may end. One not named by a read yet
    /// is not assumed to be.
    func isPlainShell(_ id: String) -> Bool {
        terminals[id].map { $0.kind == .shell && $0.sessionId == nil } ?? false
    }

    /// The shell [tab] shows is the one the reader used last.
    func noteShown(_ tab: InspectorTab, projectId: String) {
        if let id = tab.terminalId, isPlainShell(id) { lastShells[projectId] = id }
    }

    /// The reader took the panel over from what opened by itself.
    func readerChose(_ tab: InspectorTab) {
        if let automaticTab, automaticTab.tab != tab { self.automaticTab = nil }
    }

    /// A project's panel state was dropped: so are the shells this remembers for it.
    func forget(projectId: String) {
        for shell in shells.removeValue(forKey: projectId) ?? [] { terminals[shell.id] = nil }
        lastShells[projectId] = nil
    }

    /// Reads the terminals again, and drops the tabs that cannot stay: a shell that ended on its own
    /// (`exit`, ended on another device), and another conversation's terminal. Not before a first
    /// read: until then every saved shell tab would look gone. A shell this client made or ended while
    /// the request was in flight is left as it is.
    func refresh(projectId: String) async {
        guard let workbench, let api = workbench.host.api else { return }
        let owner = api.targetServerId ?? api.serverOf(objectId: projectId)
        let before = Set(terminals.keys)
        guard let response = try? await api.forServer(serverId: owner).terminals(),
              workbench.host.api === api else { return }
        let all = response.filter { $0.projectId == projectId }
        let live = all.filter { $0.kind == .shell && $0.state != .exited && $0.sessionId == nil && !ending.contains($0.id) }
        let added = shells(of: projectId).filter { shell in !before.contains(shell.id) && !all.contains { $0.id == shell.id } }
        shells[projectId] = live + added
        var named = Dictionary(all.filter { !ending.contains($0.id) }.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for shell in added { named[shell.id] = shell }
        terminals = terminals.filter { $0.value.projectId != projectId || !before.contains($0.key) }
        terminals.merge(named) { _, latest in latest }
        let known = Set(shells(of: projectId).map(\.id))
        let agent = workbench.selected?.terminalId
        for key in workbench.panels.keys(forProject: projectId) {
            let gone = workbench.inspectorState(of: key).tabs.filter { tab in
                guard let id = tab.terminalId, id != agent else { return false }
                if known.contains(id) { return false }
                // A terminal that is not a plain shell (another conversation's) has no place here; one the
                // server no longer lists, or that has exited, is gone.
                guard let info = named[id] else { return true }
                return info.state == .exited || !(info.kind == .shell && info.sessionId == nil)
            }
            workbench.dropInspectorTabs(gone, projectId: key)
        }
    }

    /// Shared by the conversation menu, home page, command palette and keyboard shortcut: the shell
    /// used last, or another of the project's, or a new one. [createNew] always starts one.
    func openShell(projectId: String? = nil, createNew: Bool = false) async {
        guard let workbench, !openingShell, !workbench.quickChatContext, !workbench.assistantContext, workbench.page == nil,
              let projectId = projectId ?? workbench.currentProjectId, projectId == workbench.currentProjectId else { return }
        let request = RequestContext { self.navigationContext }
        openingShell = true
        defer { openingShell = false }
        do {
            guard let api = workbench.host.api else { throw LocalPairing.Failure(message: String(localized: "服务器未连接，请稍后重试")) }
            let info: TerminalInfo
            if createNew {
                info = try await api.createShellTerminal(projectId: projectId, title: nil)
            } else {
                await refresh(projectId: projectId)
                let running = shells(of: projectId)
                if let existing = running.first(where: { $0.id == lastShells[projectId] }) ?? running.first {
                    info = existing
                } else {
                    guard request.isCurrent else { return }
                    info = try await api.createShellTerminal(projectId: projectId, title: nil)
                }
            }
            guard request.isCurrent else { return }
            error = nil
            reveal(info)
        } catch {
            if request.isCurrent { self.error = error.riffetMessage }
        }
    }

    private var navigationContext: String {
        guard let workbench else { return "" }
        return "\(workbench.currentProjectId ?? "")|\(workbench.page?.rawValue ?? "")|\(navigationRevision)"
    }

    /// Shows [terminal] as a tab of its project's panel, and gives it the keys.
    func reveal(_ terminal: TerminalInfo) {
        guard let workbench, terminal.projectId == workbench.currentProjectId, workbench.page == nil else { return }
        if !shells(of: terminal.projectId).contains(where: { $0.id == terminal.id }) {
            shells[terminal.projectId, default: []].append(terminal)
        }
        terminals[terminal.id] = terminal
        lastShells[terminal.projectId] = terminal.id
        workbench.showsTerminalPage = false
        focusTarget = terminal.id
        automaticTab = nil
        workbench.openInspectorTab(.terminal(terminal.id))
    }

    /// Closes [tab]: a plain shell ends, after asking once when a command runs in it; any other tab
    /// (the agent's terminal, a view) only leaves the panel.
    func close(_ tab: InspectorTab, projectId: String, panelKey: String? = nil, among shown: [InspectorTab]? = nil) {
        guard let workbench else { return }
        let key = panelKey ?? workbench.inspectorKey
        // A terminal no read has named yet (a tab restored at launch) is read first: `requestEnd`
        // decides once it knows whether it is a plain shell.
        guard let id = tab.terminalId, isPlainShell(id) || terminals[id] == nil else {
            workbench.closeInspectorTab(tab, projectId: key, among: shown)
            return
        }
        requestEnd(id, projectId: projectId, panelKey: key)
    }

    /// Ends a plain shell. The server's own reading decides whether to ask: only a shell known to be at
    /// its prompt with no child processes or listening ports ends without a question.
    func requestEnd(_ id: String, projectId: String, panelKey: String? = nil) {
        guard let workbench, pendingEnd == nil else { return }
        let key = panelKey ?? workbench.inspectorKey
        Task {
            await refresh(projectId: projectId)
            // Gone, exited, or not a plain shell after all (an agent's terminal): the tab only leaves.
            guard let info = terminals[id], info.state != .exited, isPlainShell(id) else {
                self.workbench?.closeInspectorTab(.terminal(id), projectId: key)
                return
            }
            let processes = try? await self.workbench?.host.api?.terminalProcesses(id: id)
            let hasRunningCommand = info.commandRunning?.boolValue != false || processes?.commandRunning?.boolValue == true
            let hasChildren = (processes?.processCount ?? 0) > 1
            let activePorts = processes?.listeningPorts ?? info.listeningPorts ?? []
            if !hasRunningCommand && !hasChildren && activePorts.isEmpty {
                endShell(id, projectId: projectId, panelKey: key)
                return
            }
            let rootPid = processes?.rootPid?.int64Value
            let maxRows = Int(BudgetsKt.TERMINAL_BUDGET_PROCESS_DETAIL_MAX_ROWS)
            var seenNames: Set<String> = []
            var childNames: [String] = []
            for process in processes?.processes ?? [] where process.pid != rootPid {
                let label = process.name.trimmingCharacters(in: .whitespacesAndNewlines)
                let entry = label.isEmpty ? String(process.pid) : label
                if seenNames.insert(entry).inserted {
                    childNames.append(entry)
                    if childNames.count >= maxRows { break }
                }
            }
            let foreground = (processes?.foregroundCommand ?? info.foregroundCommand)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let portLabels = activePorts.map { port in
                port.processName.isEmpty ? ":\(port.port)" : ":\(port.port) (\(port.processName))"
            }
            pendingEnd = PendingEnd(
                id: id,
                projectId: projectId,
                panelKey: key,
                childProcesses: childNames,
                foregroundCommand: foreground?.isEmpty == false ? foreground : nil,
                listeningPorts: portLabels
            )
        }
    }

    /// Ends a shell and takes its tab away at once; if the server cannot stop it the tab comes back,
    /// where it was, shown if it was.
    private func endShell(_ id: String, projectId: String, panelKey: String) {
        guard let workbench else { return }
        let tab = InspectorTab.terminal(id)
        let before = workbench.inspectorState(of: panelKey)
        let index = before.tabs.firstIndex(of: tab)
        let info = terminals[id]
        ending.insert(id)
        workbench.closeInspectorTab(tab, projectId: panelKey)
        shells[projectId]?.removeAll { $0.id == id }
        terminals[id] = nil
        evictController(for: id)
        Task {
            defer { ending.remove(id) }
            do {
                guard let api = workbench.host.api else { throw LocalPairing.Failure(message: String(localized: "服务器未连接，请稍后重试")) }
                _ = try await api.closeTerminal(id: id)
            } catch {
                if let info {
                    terminals[id] = info
                    if info.projectId == projectId { shells[projectId, default: []].append(info) }
                }
                // Ended from the new-tab page's list, it had no tab to come back to.
                if index != nil {
                    workbench.restoreInspectorTab(tab, at: index, projectId: panelKey, selected: before.tab == tab, open: before.open)
                }
                endError = error.riffetMessage
            }
        }
    }

    /// The reader's word on the shell [pendingEnd] names.
    func confirmEnd() {
        guard let pending = pendingEnd else { return }
        pendingEnd = nil
        endShell(pending.id, projectId: pending.projectId, panelKey: pending.panelKey)
    }

    // MARK: The conversation's own terminal

    /// The agent's terminal as a tab; it is the session's, so closing the tab leaves the session running.
    /// Opened by itself, it takes the panel as it finds it (closed, or on another tab) and gives it back.
    func showAgentTerminal(_ session: Session, automatically: Bool = false) {
        guard let workbench, !workbench.quickChatContext, !workbench.showingHome, workbench.page == nil, workbench.selected?.id == session.id, let id = session.terminalId else { return }
        let tab = InspectorTab.terminal(id)
        let key = workbench.inspectorKey
        let state = workbench.inspectorState(of: key)
        // A background attention event must not replace a terminal the reader is in: the terminal view,
        // or a shell shown in the panel.
        if automatically && (workbench.showsTerminalPage || (state.open && state.tab.terminalId != nil && state.tab != tab)) { return }
        workbench.showsTerminalPage = false
        if !automatically { focusTarget = id }
        workbench.openInspectorTab(tab)
        automaticTab = automatically
            ? AutomaticOpen(key: key, tab: tab, wasOpen: state.open, previous: state.tab, existed: state.tabs.contains(tab))
            : nil
    }

    /// Puts the panel back as it was before the terminal opened by itself, as its interaction clears or
    /// its conversation is left. What the reader opened stays.
    func hide() {
        navigationRevision += 1
        guard let opened = automaticTab, let workbench else { return }
        automaticTab = nil
        workbench.restoreInspector(projectId: opened.key, removing: opened.existed ? nil : opened.tab, open: opened.wasOpen, selected: opened.previous)
    }

    /// The conversation changed: the previous one's terminal has no place in the panel. [keeping] is the
    /// terminal of the conversation now shown.
    func dropAgentTabs(keeping id: String?) {
        guard let workbench else { return }
        let key = workbench.inspectorKey
        // A conversation's terminal opened since the last read is not named by it yet.
        let agents = Set(workbench.list.sessions.compactMap(\.terminalId))
        let drop = workbench.inspectorState(of: key).tabs.filter { tab in
            guard let terminal = tab.terminalId, terminal != id else { return false }
            if agents.contains(terminal) { return true }
            guard let info = terminals[terminal] else { return false }
            return !(info.kind == .shell && info.sessionId == nil)
        }
        workbench.dropInspectorTabs(drop, projectId: key)
    }

    /// The panel shows a terminal.
    var shown: Bool {
        get { workbench.map { $0.inspector.open && $0.inspector.tab.terminalId != nil } ?? false }
        set {
            guard let workbench else { return }
            if newValue {
                if let session = workbench.selected, !workbench.showingHome, session.terminalId != nil { showAgentTerminal(session) }
                else { Task { await openShell() } }
            } else if shown {
                workbench.setInspectorOpen(false)
            }
        }
    }

    /// ⌃`: the shell used last, a new one when the project has none; from a shell it puts the panel away.
    func toggle() {
        guard let workbench, !workbench.quickChatContext, !workbench.assistantContext else { return }
        let state = workbench.inspector
        if state.open, !workbench.showsTerminalPage, let id = state.tab.terminalId, isPlainShell(id) {
            workbench.setInspectorOpen(false)
            NotificationCenter.default.post(name: .riffetFocusComposer, object: workbench)
        } else {
            Task { await openShell() }
        }
    }
}
