import AppKit
import Foundation
import RiffetKit

struct PreviewTarget: Equatable {
    let path: String
    let line: Int?
    /// The project the path belongs to; nil means the panel's current project. A called Agent's
    /// worktree output carries its own project so the panel reads it through that checkout.
    let projectId: String?
    let token: Int
    let at: Date
}

extension Workbench {
    // MARK: Side panel

    /// Panel state key: every conversation has its own isolated panel state (`session:<sessionId>`).
    func inspectorKey(for session: Session) -> String { InspectorPanels.sessionKey(session.id) }

    var inspectorKey: String {
        if !showingHome, let selected { return inspectorKey(for: selected) }
        return InspectorPanels.homeKey(projectId: currentProjectId, memberId: currentProjectId.flatMap { project($0)?.agentMemberId })
    }

    var currentInspectorSessionId: String? { !showingHome ? selected?.id : nil }

    /// Every stored panel key belonging to [projectId] (its conversations plus any project/member home key),
    /// paired with that conversation's own agent terminal ID so refreshing shells never drops another session's agent terminal.
    func inspectorKeys(forProject projectId: String) -> [(key: String, agentTerminalId: String?)] {
        var result: [(key: String, agentTerminalId: String?)] = []
        var seen: Set<String> = []
        for session in list.sessions where session.projectId == projectId {
            let key = inspectorKey(for: session)
            if panels.states[key] != nil, seen.insert(key).inserted {
                result.append((key, session.terminalId))
            }
        }
        let homeKey = InspectorPanels.homeKey(projectId: projectId)
        if panels.states[homeKey] != nil, seen.insert(homeKey).inserted {
            result.append((homeKey, nil))
        }
        let memberSuffix = ":\(projectId)"
        for key in panels.states.keys where key.hasPrefix("home:member:") && key.hasSuffix(memberSuffix) {
            if seen.insert(key).inserted {
                result.append((key, nil))
            }
        }
        return result
    }

    func isPerSessionInspectorTab(_ tab: InspectorTab) -> Bool {
        inspectorViews.first { $0.tab == tab }?.isPerSession == true
    }

    func prunePerSessionInspectorTabs() {
        panels.prunePerSessionTabs(Set(inspectorViews.filter(\.isPerSession).map(\.tab)))
    }

    /// The panel's state for the active conversation (or home scope when no conversation is open).
    var inspector: InspectorPanelState { panels.state(inspectorKey) }

    func inspectorState(of key: String) -> InspectorPanelState { panels.state(key) }

    /// The panel is maximized and nothing takes the area back: a page or the terminal view.
    var inspectorMaximized: Bool {
        let state = inspector
        return state.open && state.maximized && page == nil && !showsTerminalPage
    }

    func setInspector(_ key: String? = nil, _ change: (inout InspectorPanelState) -> Void) {
        panels.update(key ?? inspectorKey, change)
    }

    func setInspectorOpen(_ open: Bool) {
        guard !inspectorUnavailable else { return }
        if open { page = nil }
        panels.setOpen(open, key: inspectorKey)
    }

    func selectInspectorTab(_ tab: InspectorTab) {
        panels.selectTab(tab, key: inspectorKey, perSession: isPerSessionInspectorTab(tab), hasSession: currentInspectorSessionId != nil)
    }

    /// The panel button is lit while the panel shows what it stands for (a view or the new-tab page).
    var inspectorButtonActive: Bool { inspector.open && inspector.tab.terminalId == nil && page == nil }

    /// The panel button's tooltip, the web's.
    var inspectorButtonLabel: LocalizedStringResource {
        if inspectorButtonActive { return "收起侧板 (⌥⌘I)" }
        return "打开侧板 (⌥⌘I)"
    }

    /// The panel button stands for every tab but the terminals (those have ⌃`), as on the web: it
    /// closes a panel showing a view or the new-tab page, and otherwise shows the last of those.
    /// From a page it brings the panel back instead of toggling one that is not on screen.
    func toggleInspector() {
        guard !inspectorUnavailable else { return }
        let state = inspector
        if page == nil, state.open, state.tab.terminalId == nil {
            setInspectorOpen(false)
            return
        }
        let last = state.tab.terminalId == nil && state.tabs.contains(state.tab) ? state.tab : state.tabs.last { $0.terminalId == nil }
        openInspectorTab(last ?? .start)
    }

    /// What a plugin's `when` condition is judged against for the open conversation or project.
    var inspectorFacts: InspectorFacts {
        let project = currentProject
        if let project { noteProjectTypes(project.id) }
        var facts = InspectorFacts(hasProject: project != nil, hasSession: !showingHome && selected != nil)
        if let project {
            facts.projectTypes = projectTypes[project.id] ?? []
            facts.projectSystem = project.system
            // The Changes view is always offered here; a task workspace's repository is not asked about.
            if !project.isTaskWorkspace { facts.capabilities.insert("git") }
        }
        return facts
    }

    /// The side panel's views on offer now, in the reader's order and without the ones they turned off.
    var inspectorViews: [InspectorViewEntry] {
        let offered = InspectorViewRegistry.available(plugins, facts: inspectorFacts)
        // The assistant's directory is not a code checkout: hide Changes (its git history is memory), keep Files for read-only previews.
        let assistant = assistantContext
        return sidebarViewPrefs.ordered(offered, id: \.id).filter { !sidebarViewPrefs.isHidden($0.id) && !(assistant && $0.tab == .changes) }
    }

    /// Every view this Mac can draw whatever the project, in the reader's order and hidden ones included:
    /// what settings lists.
    var configurableInspectorViews: [InspectorViewEntry] {
        sidebarViewPrefs.ordered(InspectorViewRegistry.available(plugins, facts: InspectorFacts(everything: true)), id: \.id)
    }

    /// The tab for a panel ID from outside, such as a link; nil when no such view is on offer.
    func inspectorTab(panel id: String) -> InspectorTab? { inspectorViews.first { $0.id == id }?.tab }

    /// Opens the panel view [panel] of conversation [sessionId], as a link names it. A plugin view is
    /// only on offer once the plugins, the conversation, its project and the project's types are
    /// known, so the request waits for them (a newer one replaces it, and it lapses after a while).
    func showPanel(_ panel: String, session sessionId: String) {
        pendingPanelSerial += 1
        let serial = pendingPanelSerial
        if panel == InspectorTab.changes.id || panel == InspectorTab.files.id {
            pendingPanel = nil
            panels.openTab(InspectorTab(rawValue: panel), key: InspectorPanels.sessionKey(sessionId), perSession: false, hasSession: true)
            return
        }
        pendingPanel = (sessionId, panel)
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(20))
            if self?.pendingPanelSerial == serial { self?.pendingPanel = nil }
        }
        resolvePendingPanel(serial)
    }

    func resolvePendingPanel(_ serial: Int) {
        guard serial == pendingPanelSerial, let pending = pendingPanel else { return }
        if !showingHome, selected?.id == pending.sessionId, let tab = inspectorTab(panel: pending.panel) {
            pendingPanel = nil
            showInspector(tab)
            return
        }
        // Re-judged on the next change to anything the offered list is made of.
        withObservationTracking {
            _ = showingHome
            _ = selected?.id
            _ = inspectorViews
        } onChange: { [weak self] in
            Task { @MainActor in self?.resolvePendingPanel(serial) }
        }
    }

    /// Shows [tab] in the panel: its own tab when it has one; otherwise it takes the place of the
    /// new-tab page being shown, or goes last.
    func showInspector(_ tab: InspectorTab) {
        guard !inspectorUnavailable else { return }
        page = nil
        panels.openTab(tab, key: inspectorKey, perSession: isPerSessionInspectorTab(tab), hasSession: currentInspectorSessionId != nil)
    }

    /// Opens a tab of the panel, such as a shell's.
    func openInspectorTab(_ tab: InspectorTab) { showInspector(tab) }

    /// Closes [tab] of the panel of [projectId] (the key on screen when nil). Its neighbour shows;
    /// closing the last one closes the panel, which opens on the new-tab page next time.
    /// [shown] is the tabs on screen: a view that is not offered now keeps its place without showing.
    func closeInspectorTab(_ tab: InspectorTab, projectId: String? = nil, among shown: [InspectorTab]? = nil) {
        panels.closeTab(tab, key: projectId ?? inspectorKey, among: shown)
    }

    /// Takes away tabs that cannot stay (a shell that ended on its own, another conversation's terminal).
    /// Not the reader closing the last one: the panel stays open, on the new-tab page.
    func dropInspectorTabs(_ tabs: [InspectorTab], projectId: String) {
        guard !tabs.isEmpty else { return }
        panels.update(projectId) { state in
            let before = state.tabs
            state.tabs.removeAll { tabs.contains($0) }
            guard state.tabs != before else { return }
            if state.tabs.isEmpty {
                if state.open { state.tabs = [.start]; state.tab = .start } else { state.tab = .start }
            } else if tabs.contains(state.tab) {
                let at = before.firstIndex(of: state.tab) ?? 0
                state.tab = state.tabs[min(at, state.tabs.count - 1)]
            }
        }
    }

    /// Puts back a tab whose closing failed: where it was, shown if it was, the panel open if it was.
    func restoreInspectorTab(_ tab: InspectorTab, at index: Int?, projectId: String, selected: Bool, open: Bool) {
        panels.update(projectId) { state in
            if !state.tabs.contains(tab) {
                state.tabs.insert(tab, at: min(index ?? state.tabs.count, state.tabs.count))
            }
            if selected { state.tab = tab }
            if open { state.open = true }
        }
    }

    /// Puts the panel back as it was before something opened [removing] in it by itself: that tab
    /// leaves (giving the new-tab page it replaced its place back), and the openness and the shown tab
    /// return. A panel the reader closed since stays closed.
    func restoreInspector(projectId: String, removing tab: InspectorTab?, open: Bool, selected: InspectorTab) {
        panels.update(projectId) { state in
            if let tab, let index = state.tabs.firstIndex(of: tab) {
                if open, selected.isStart, !state.tabs.contains(.start) { state.tabs[index] = .start }
                else { state.tabs.remove(at: index) }
            }
            if !open { state.open = false }
            if state.tabs.contains(selected) { state.tab = selected }
            else if !state.tabs.contains(state.tab) { state.tab = state.tabs.last ?? .start }
        }
    }

    /// Full screen covers the conversation; leaving the project, closing the panel, or opening a page
    /// or the terminal view leaves it again, as on the web.
    func toggleInspectorMaximized() {
        guard page == nil, !inspectorUnavailable else { return }
        if inspectorMaximized {
            exitInspectorMaximized()
        } else {
            showsTerminalPage = false
            panels.setMaximized(true, key: inspectorKey)
            // The conversation stays laid out under the panel; its composer must not keep the keys.
            if let window = NSApp.keyWindow, window.firstResponder is NSTextView { window.makeFirstResponder(nil) }
        }
    }

    func exitInspectorMaximized(_ key: String? = nil) {
        panels.setMaximized(false, key: key ?? inspectorKey)
    }

    func noteProjectTypes(_ projectId: String) {
        if projectTypesRevision != PluginsStore.shared.revision {
            projectTypesRevision = PluginsStore.shared.revision
            projectTypesRead.removeAll()
        }
        if let read = projectTypesRead[projectId], Date().timeIntervalSince(read) < 60 { return }
        guard projectTypesLoading.insert(projectId).inserted else { return }
        Task { [weak self] in await self?.loadProjectTypes(projectId) }
    }

    /// A failed read keeps the last answer; the next view list asks again after a minute.
    func loadProjectTypes(_ projectId: String) async {
        defer { projectTypesLoading.remove(projectId) }
        projectTypesRead[projectId] = Date()
        guard let api = host.api, let response = try? await api.taskActions(projectId: projectId) else { return }
        let types = Set(response.projectTypes)
        if projectTypes[projectId] != types { projectTypes[projectId] = types }
    }

    /// Opens [path] in the file panel, showing the panel first. [projectId] names the project the
    /// path belongs to when it differs from the panel's project (a called Agent's worktree output);
    /// the panel turns a relative path into an absolute one before reading it.
    func preview(path: String, line: Int? = nil, projectId: String? = nil) {
        previewTarget = PreviewTarget(path: path, line: line, projectId: projectId, token: (previewTarget?.token ?? 0) + 1, at: .now)
        showInspector(.files)
    }

    /// The registered project whose checkout contains an absolute [path], longest cwd first.
    /// Managed worktrees are registered as their own projects, so a called Agent's isolated files
    /// resolve to the worktree project instead of the conversation's origin project.
    func project(owningPath path: String, inProject projectId: String) -> Project? {
        let expanded = (path == "~" || path.hasPrefix("~/")) ? (path as NSString).expandingTildeInPath : path
        guard expanded.hasPrefix("/") else { return nil }
        let standardized = URL(fileURLWithPath: expanded).standardized.path
        let aliases: (String) -> [String] = { root in
            let variants = [root, root.hasPrefix("/private/") ? String(root.dropFirst("/private".count)) : "/private\(root)"]
            return variants.map { URL(fileURLWithPath: $0).standardized.path }
        }
        let server = serverOf(projectId)
        return projectList.filter { serverOf($0.id) == server }
            .flatMap { project in aliases(project.cwd).map { root in (project: project, root: root) } }
            .filter { standardized == $0.root || standardized.hasPrefix($0.root + "/") }
            .sorted { $0.root.count > $1.root.count }
            .first?.project
    }
}
