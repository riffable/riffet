import Foundation
import RiffetKit

extension InspectorTab {
    /// The new-tab page. View IDs never start with `@`, so the page and shells cannot collide with one.
    static let start = InspectorTab(rawValue: "@start")
    private static let terminalPrefix = "@terminal:"

    static func terminal(_ id: String) -> InspectorTab { InspectorTab(rawValue: terminalPrefix + id) }

    var isStart: Bool { self == .start }

    /// The terminal a tab shows, nil for a view or the new-tab page.
    var terminalId: String? {
        rawValue.hasPrefix(Self.terminalPrefix) ? String(rawValue.dropFirst(Self.terminalPrefix.count)) : nil
    }
}

/// The side panel's state for one project (or `home` when there is none): whether it is open, and the
/// tabs the reader opened in it. A tab is what is open there: a view, a shell of the project, or the
/// new-tab page.
struct InspectorPanelState: Codable, Equatable {
    var open = false
    /// The tab shown; one of `tabs` while the panel is open.
    var tab = InspectorTab.start
    var tabs: [InspectorTab] = []
    /// The panel covers the whole conversation area; the sidebar stays.
    var maximized = false
    /// Last change, to drop the oldest entries past the limit.
    var touched: Double = 0

    /// Nothing worth keeping: closed, and no tab but the new-tab page.
    var isDefault: Bool { !open && tabs.allSatisfy(\.isStart) && tab.isStart && !maximized }

    init() {}

    /// Field by field, so a field added later does not drop every stored state.
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        open = try values.decodeIfPresent(Bool.self, forKey: .open) ?? false
        tab = try values.decodeIfPresent(InspectorTab.self, forKey: .tab) ?? .start
        tabs = try values.decodeIfPresent([InspectorTab].self, forKey: .tabs) ?? []
        maximized = try values.decodeIfPresent(Bool.self, forKey: .maximized) ?? false
        touched = try values.decodeIfPresent(Double.self, forKey: .touched) ?? 0
    }

    /// Settles what a change left: a tab shown that is not in the list is opened (it takes the place of
    /// the new-tab page that was showing, as a browser's new tab does, otherwise it goes last), an open
    /// panel with no tab shows the new-tab page, and a closed one keeps no new-tab page.
    mutating func settle(after before: InspectorPanelState) {
        if !open { maximized = false }
        if open {
            if !tabs.contains(tab) && !(tabs.isEmpty && tab.isStart) {
                if before.open, before.tab.isStart, !tab.isStart, let index = tabs.firstIndex(of: .start) {
                    tabs[index] = tab
                } else {
                    tabs.append(tab)
                }
            }
            if tabs.isEmpty { tabs = [.start]; tab = .start }
            // A shown tab is always one of the list; nothing else could be closed or shown.
            if !tabs.contains(tab) { tab = tabs[0] }
        } else if tabs.allSatisfy(\.isStart) {
            tabs = []
        }
        let limit = Int(BudgetsKt.PANEL_TABS_BUDGET_TABS_PER_PROJECT)
        while tabs.count > limit, let index = tabs.firstIndex(where: { $0 != tab }) { tabs.remove(at: index) }
    }
    /// Settles a per-session bucket: holds only per-session view tabs (never `.start`), closes when empty.
    mutating func settleSession() {
        tabs.removeAll(where: \.isStart)
        if !open { maximized = false }
        if open && !tab.isStart && !tabs.contains(tab) {
            tabs.append(tab)
        }
        if tabs.isEmpty {
            open = false
            maximized = false
            tab = .start
        } else if !tab.isStart && !tabs.contains(tab) {
            tab = tabs[0]
        }
    }
}

/// The side panel's state per project/member scope (and `home`), remembered across launches, plus
/// in-memory per-session state for `instances: "per-session"` views (browser, phone screen).
/// Written only by the reader's own actions; the most recently used `PANEL_TABS_BUDGET.rememberedProjects` are kept.
/// Windows share one stored map.
@MainActor
@Observable
final class InspectorPanels {
    private(set) var states: [String: InspectorPanelState] = InspectorPanels.load()
    private(set) var sessionStates: [String: InspectorPanelState] = [:]
    private static let storageKey = "riffet.inspector-projects"
    /// The per-conversation map this replaced.
    private static let retiredKey = "riffet.inspector-states"
    private static var limit: Int { Int(BudgetsKt.PANEL_TABS_BUDGET_REMEMBERED_PROJECTS) }

    /// Told when a project's state is dropped (nothing left in it, or past the limit), so what is kept
    /// beside it can go too.
    @ObservationIgnored var onDrop: ((String) -> Void)?

    func state(_ key: String) -> InspectorPanelState { states[key] ?? InspectorPanelState() }

    func sessionState(_ sessionId: String) -> InspectorPanelState { sessionStates[sessionId] ?? InspectorPanelState() }

    /// All panel keys bound to [projectId]: the regular project key plus any `member:<memberId>:<projectId>` scopes.
    func keys(forProject projectId: String) -> [String] {
        var result = [projectId]
        let suffix = ":\(projectId)"
        for key in states.keys where key.hasPrefix("member:") && key.hasSuffix(suffix) {
            result.append(key)
        }
        return result
    }

    /// Combines the scope's project tabs with the active conversation's `per-session` tabs.
    func mergedState(key: String, sessionId: String?) -> InspectorPanelState {
        let project = state(key)
        let session = sessionId.map { sessionState($0) }
        let projectTabs = project.tabs
        let sessionTabs = session?.tabs ?? []
        let tabs = projectTabs + sessionTabs
        let projectOpen = project.open && !projectTabs.isEmpty
        let sessionOpen = session?.open == true && !sessionTabs.isEmpty
        let open = projectOpen || sessionOpen
        var merged = InspectorPanelState()
        merged.open = open
        merged.tabs = tabs
        if let session, !session.tab.isStart, sessionTabs.contains(session.tab) {
            merged.tab = session.tab
        } else if projectTabs.contains(project.tab) {
            merged.tab = project.tab
        } else {
            merged.tab = tabs.first ?? .start
        }
        merged.maximized = open && (project.maximized || session?.maximized == true)
        return merged
    }

    func update(_ key: String, _ change: (inout InspectorPanelState) -> Void) {
        var state = states[key] ?? InspectorPanelState()
        let before = state
        change(&state)
        state.settle(after: before)
        guard state != before else { return }
        if state.isDefault {
            states[key] = nil
            onDrop?(key)
        } else {
            state.touched = Date().timeIntervalSince1970
            states[key] = state
        }
        if states.count > Self.limit {
            let drop = states.sorted { $0.value.touched < $1.value.touched }.prefix(states.count - Self.limit)
            for (key, _) in drop { states[key] = nil; onDrop?(key) }
        }
        persistKey(key)
    }

    func updateSession(_ sessionId: String, _ change: (inout InspectorPanelState) -> Void) {
        var state = sessionStates[sessionId] ?? InspectorPanelState()
        let before = state
        change(&state)
        state.settleSession()
        guard state != before else { return }
        if state.isDefault {
            sessionStates[sessionId] = nil
        } else {
            state.touched = Date().timeIntervalSince1970
            sessionStates[sessionId] = state
        }
    }

    /// Removes legacy persisted `per-session` tabs from project/member buckets so browser/phone-screen
    /// tabs never bleed across conversations after upgrading.
    func prunePerSessionTabs(_ perSession: Set<InspectorTab>) {
        guard !perSession.isEmpty else { return }
        for key in Array(states.keys) {
            guard let existing = states[key], existing.tabs.contains(where: { perSession.contains($0) }) else { continue }
            update(key) { state in
                state.tabs.removeAll { perSession.contains($0) }
                if perSession.contains(state.tab) { state.tab = state.tabs.first ?? .start }
                if state.tabs.isEmpty { state.open = false; state.maximized = false }
            }
        }
    }

    func setOpen(_ open: Bool, key: String, sessionId: String?) {
        if !open {
            update(key) { $0.open = false; $0.maximized = false }
            if let sessionId { updateSession(sessionId) { $0.open = false; $0.maximized = false } }
            return
        }
        let hasProjectTabs = !state(key).tabs.isEmpty
        let session = sessionId.map { sessionState($0) }
        let hasSessionTabs = session.map { !$0.tabs.isEmpty } ?? false
        let activeIsSession = hasSessionTabs && session.map { !$0.tab.isStart && $0.tabs.contains($0.tab) } == true
        if !hasProjectTabs && !hasSessionTabs {
            update(key) { $0.open = true; $0.tab = .start }
        } else if activeIsSession, let sessionId {
            updateSession(sessionId) { $0.open = true }
        } else if hasProjectTabs {
            update(key) { $0.open = true }
        } else if let sessionId {
            updateSession(sessionId) { state in
                state.open = true
                if state.tab.isStart, let first = state.tabs.first { state.tab = first }
            }
        }
    }

    func selectTab(_ tab: InspectorTab, key: String, sessionId: String?, perSession: Bool) {
        if perSession {
            guard let sessionId else { return }
            updateSession(sessionId) { state in
                if !tab.isStart && !state.tabs.contains(tab) { state.tabs.append(tab) }
                state.tab = tab
            }
            return
        }
        update(key) { $0.tab = tab }
        if let sessionId, sessionStates[sessionId] != nil {
            updateSession(sessionId) { $0.tab = .start }
        }
    }

    func openTab(_ tab: InspectorTab, key: String, sessionId: String?, perSession: Bool) {
        let merged = mergedState(key: key, sessionId: sessionId)
        if perSession {
            guard let sessionId else { return }
            let already = sessionState(sessionId).tabs.contains(tab)
            if !already && merged.open && merged.tab.isStart {
                update(key) { state in
                    state.tabs.removeAll(where: \.isStart)
                    if state.tabs.isEmpty { state.open = false; state.tab = .start }
                    else if state.tab.isStart { state.tab = state.tabs[0] }
                }
            }
            updateSession(sessionId) { $0.open = true; $0.tab = tab }
            return
        }
        update(key) { $0.open = true; $0.tab = tab }
        if let sessionId, sessionStates[sessionId] != nil {
            updateSession(sessionId) { $0.tab = .start }
        }
    }

    func closeTab(_ tab: InspectorTab, key: String, sessionId: String?, among shown: [InspectorTab]?, isPerSession: (InspectorTab) -> Bool) {
        let merged = mergedState(key: key, sessionId: sessionId)
        let visible = shown ?? merged.tabs
        let remaining = visible.filter { $0 != tab }
        if isPerSession(tab), let sessionId {
            updateSession(sessionId) { state in
                state.tabs.removeAll { $0 == tab }
                if state.tab == tab { state.tab = .start }
                if state.tabs.isEmpty { state.open = false }
            }
        } else {
            update(key) { state in
                state.tabs.removeAll { $0 == tab }
                if state.tab == tab { state.tab = state.tabs.first ?? .start }
                if state.tabs.isEmpty { state.open = false }
            }
        }
        if remaining.isEmpty {
            update(key) { state in
                state.tabs.removeAll(where: \.isStart)
                state.open = false
                state.maximized = false
                state.tab = state.tabs.first ?? .start
            }
            if let sessionId, sessionStates[sessionId] != nil {
                updateSession(sessionId) { $0.open = false; $0.maximized = false; $0.tab = .start }
            }
            return
        }
        if merged.tab == tab {
            let nextTab = remaining[min(visible.firstIndex(of: tab) ?? 0, remaining.count - 1)]
            if isPerSession(nextTab), let sessionId {
                updateSession(sessionId) { $0.open = true; $0.tab = nextTab }
            } else {
                update(key) { $0.open = true; $0.tab = nextTab }
                if let sessionId, sessionStates[sessionId] != nil {
                    updateSession(sessionId) { $0.tab = .start }
                }
            }
        }
    }

    func setMaximized(_ maximized: Bool, key: String, sessionId: String?) {
        if !maximized {
            update(key) { $0.maximized = false }
            if let sessionId, sessionStates[sessionId] != nil {
                updateSession(sessionId) { $0.maximized = false }
            }
            return
        }
        let merged = mergedState(key: key, sessionId: sessionId)
        if let sessionId, !merged.tab.isStart, sessionState(sessionId).tabs.contains(merged.tab) {
            updateSession(sessionId) { $0.open = true; $0.maximized = true }
        } else {
            update(key) { $0.open = true; $0.maximized = true }
        }
    }

    private func persistKey(_ key: String) {
        // Windows share one stored map; each writes only its own key into what is stored now.
        var stored = Self.load()
        stored[key] = states[key]
        if stored.count > Self.limit {
            for (key, _) in stored.sorted(by: { $0.value.touched < $1.value.touched }).prefix(stored.count - Self.limit) { stored[key] = nil }
        }
        if let data = try? JSONEncoder().encode(stored) { UserDefaults.standard.set(data, forKey: Self.storageKey) }
    }

    private static func load() -> [String: InspectorPanelState] {
        UserDefaults.standard.removeObject(forKey: retiredKey)
        guard let data = UserDefaults.standard.data(forKey: storageKey) else { return [:] }
        return (try? JSONDecoder().decode([String: InspectorPanelState].self, from: data)) ?? [:]
    }
}
