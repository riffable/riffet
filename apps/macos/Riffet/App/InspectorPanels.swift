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
}

/// The side panel's state per project (and `home`), remembered across launches. Written only by the
/// reader's own actions; the most recently used `PANEL_TABS_BUDGET.rememberedProjects` are kept.
/// Windows share one stored map.
@MainActor
@Observable
final class InspectorPanels {
    private(set) var states: [String: InspectorPanelState] = InspectorPanels.load()
    private static let storageKey = "riffet.inspector-projects"
    /// The per-conversation map this replaced.
    private static let retiredKey = "riffet.inspector-states"
    private static var limit: Int { Int(BudgetsKt.PANEL_TABS_BUDGET_REMEMBERED_PROJECTS) }

    /// Told when a project's state is dropped (nothing left in it, or past the limit), so what is kept
    /// beside it can go too.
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
