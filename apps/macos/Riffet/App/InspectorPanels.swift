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

/// The side panel's state for one conversation (`session:<id>`) or home scope (`home:...`): whether
/// it is open, and the tabs the reader opened in it. A tab is a view, a shell, or the new-tab page.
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
}

/// The side panel's state isolated per conversation (`session:<id>`) and home scope (`home:...`),
/// remembered across launches. Views declared `instances: "per-session"` (browser, phone screen)
/// live in the conversation's in-memory state and are omitted when persisting to UserDefaults.
/// Written only by the reader's own actions; the most recently used `PANEL_TABS_BUDGET.rememberedProjects` are kept.
/// Windows share one stored map.
@MainActor
@Observable
final class InspectorPanels {
    private(set) var states: [String: InspectorPanelState]
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var perSessionTabs: Set<InspectorTab> = []
    static let storageKey = "riffet.inspector-sessions"
    /// Retired project-scoped and legacy maps replaced by session-isolated storage.
    static let retiredKeys = ["riffet.inspector-projects", "riffet.inspector-states"]
    private static var limit: Int { Int(BudgetsKt.PANEL_TABS_BUDGET_REMEMBERED_PROJECTS) }

    /// Panel key for a conversation (`session:<sessionId>`).
    static func sessionKey(_ sessionId: String) -> String { "session:\(sessionId)" }

    /// Panel key for a new-session / project / member home page (no active conversation).
    static func homeKey(projectId: String?, memberId: String? = nil) -> String {
        guard let projectId, !projectId.isEmpty else { return "home" }
        if let memberId, !memberId.isEmpty { return "home:member:\(memberId):\(projectId)" }
        return "home:\(projectId)"
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        self.states = Self.load(from: defaults)
    }

    /// Told when a panel state is dropped (nothing left in it, or past the limit).
    @ObservationIgnored var onDrop: ((String) -> Void)?

    func state(_ key: String) -> InspectorPanelState { states[key] ?? InspectorPanelState() }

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

    /// Registers `instances: "per-session"` tabs so they never persist across launches and are pruned from home buckets.
    func prunePerSessionTabs(_ perSession: Set<InspectorTab>) {
        guard perSession != perSessionTabs else { return }
        perSessionTabs = perSession
        guard !perSession.isEmpty else { return }
        for key in Array(states.keys) where !key.hasPrefix("session:") {
            guard let existing = states[key], existing.tabs.contains(where: { perSession.contains($0) }) else { continue }
            update(key) { state in
                state.tabs.removeAll { perSession.contains($0) }
                if perSession.contains(state.tab) { state.tab = state.tabs.first ?? .start }
                if state.tabs.isEmpty { state.open = false; state.maximized = false }
            }
        }
        var stored = Self.load(from: defaults)
        var storedChanged = false
        for (key, existing) in stored where existing.tabs.contains(where: { perSession.contains($0) }) {
            stored[key] = persistable(existing)
            storedChanged = true
        }
        if storedChanged, let data = try? JSONEncoder().encode(stored) {
            defaults.set(data, forKey: Self.storageKey)
        }
    }

    func setOpen(_ open: Bool, key: String) {
        update(key) { state in
            state.open = open
            if !open { state.maximized = false }
            else if state.tabs.isEmpty { state.tab = .start }
            else if !state.tabs.contains(state.tab) { state.tab = state.tabs[0] }
        }
    }

    func selectTab(_ tab: InspectorTab, key: String, perSession: Bool, hasSession: Bool) {
        if perSession && !hasSession { return }
        update(key) { state in
            if !tab.isStart && !state.tabs.contains(tab) { state.tabs.append(tab) }
            state.tab = tab
        }
    }

    func openTab(_ tab: InspectorTab, key: String, perSession: Bool, hasSession: Bool) {
        if perSession && !hasSession { return }
        update(key) { state in
            state.open = true
            state.tab = tab
        }
    }

    func closeTab(_ tab: InspectorTab, key: String, among shown: [InspectorTab]?) {
        update(key) { state in
            let visible = shown ?? state.tabs
            let remaining = visible.filter { $0 != tab }
            state.tabs.removeAll { $0 == tab }
            if remaining.isEmpty {
                state.tabs.removeAll(where: \.isStart)
                state.open = false
                state.maximized = false
                state.tab = state.tabs.first ?? .start
                return
            }
            if state.tab == tab {
                state.tab = remaining[min(visible.firstIndex(of: tab) ?? 0, remaining.count - 1)]
            } else if !state.tabs.contains(state.tab) {
                state.tab = state.tabs.first ?? .start
            }
        }
    }

    func setMaximized(_ maximized: Bool, key: String) {
        update(key) { state in
            if maximized {
                state.open = true
                state.maximized = true
            } else {
                state.maximized = false
            }
        }
    }

    private func persistable(_ state: InspectorPanelState?) -> InspectorPanelState? {
        guard var copy = state else { return nil }
        if !perSessionTabs.isEmpty {
            copy.tabs.removeAll { perSessionTabs.contains($0) }
            if perSessionTabs.contains(copy.tab) { copy.tab = copy.tabs.first ?? .start }
            if copy.tabs.isEmpty {
                copy.open = false
                copy.maximized = false
                copy.tab = .start
            }
        }
        return copy.isDefault ? nil : copy
    }

    private func persistKey(_ key: String) {
        // Windows share one stored map; each writes only its own key into what is stored now.
        var stored = Self.load(from: defaults)
        stored[key] = persistable(states[key])
        if stored.count > Self.limit {
            for (key, _) in stored.sorted(by: { $0.value.touched < $1.value.touched }).prefix(stored.count - Self.limit) { stored[key] = nil }
        }
        if let data = try? JSONEncoder().encode(stored) { defaults.set(data, forKey: Self.storageKey) }
    }

    private static func load(from defaults: UserDefaults) -> [String: InspectorPanelState] {
        for key in retiredKeys { defaults.removeObject(forKey: key) }
        guard let data = defaults.data(forKey: storageKey) else { return [:] }
        return (try? JSONDecoder().decode([String: InspectorPanelState].self, from: data)) ?? [:]
    }
}
