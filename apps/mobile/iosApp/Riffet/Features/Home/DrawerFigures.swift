import Foundation
import RiffetKit

/**
 * What 用量 shows for one server (mobile.md §2.7): each Agent's tightest quota window, read at global scope (no
 * project), and the sessions of the last 30 days. The last successful read is kept on this device per server, so the
 * phone's side panel and the iPad's server switcher show it at once, before any request; `refresh` reads again (each
 * time one of them opens, nothing polls) and each figure is replaced in place as its read lands. A failed read keeps
 * what was there and says nothing. Android's is `DrawerFigures` in `ui/app/WorkbenchDrawer.kt`.
 *
 * At most `MODEL_PICKER_BUDGET_STORED_SCOPES` servers are kept, least recently written dropped first, and a read
 * older than `MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS` is not shown: the model picker's quota bounds.
 */
@MainActor @Observable
final class DrawerFigures {
    struct Quota: Codable, Equatable, Identifiable {
        let agent: String
        let label: String
        let plan: String?
        /// The window's share left on one line, 「5h 33% left」.
        let left: String
        let leftPercent: Int
        var id: String { agent }
    }

    private struct Stored: Codable {
        let server: String
        let at: Date
        var sessions: Int64?
        var quotas: [Quota]
    }

    private(set) var quotas: [Quota]
    /// Sessions in the last 30 days, as the stats page's default range counts them.
    private(set) var sessions: Int64?
    /// Nothing kept for this server and the first read still out: 用量 holds its place.
    private(set) var pending: Bool
    private let server: String
    private static let key = "riffet.ios.drawer-figures-v1"
    // perf-rules: allow bounded in `of` to MODEL_PICKER_BUDGET_STORED_SCOPES servers
    private static var shared: [String: DrawerFigures] = [:]

    /// The figures for the server at `baseURL`, the same object for every reader.
    static func of(_ baseURL: URL) -> DrawerFigures {
        if let hit = shared[baseURL.absoluteString] { return hit }
        // As many as are stored; another server's object is made again from storage when next asked for.
        if shared.count >= Int(BudgetsKt.MODEL_PICKER_BUDGET_STORED_SCOPES), let other = shared.keys.first { shared[other] = nil }
        let made = DrawerFigures(server: baseURL.absoluteString)
        shared[baseURL.absoluteString] = made
        return made
    }

    private init(server: String) {
        self.server = server
        let saved = Self.stored().first { $0.server == server }
        quotas = saved?.quotas ?? []
        sessions = saved?.sessions
        pending = saved == nil
    }

    /// What a reader keys `refresh` on: the server, whether its Agent list has loaded, and the Agents in it.
    static func readKey(_ workbench: Workbench) -> [String] {
        [workbench.baseURL.absoluteString, workbench.backendsLoaded && workbench.backendError == nil ? "loaded" : ""]
            + workbench.backends.filter(\.available).map(\.agent)
    }

    /// Readers key the call on `readKey`, so it runs again once the list arrives; before that an empty list
    /// would read as "no quotas" and overwrite what was kept.
    func refresh(_ workbench: Workbench) async {
        guard let api = workbench.api, workbench.backendsLoaded, workbench.backendError == nil else { return }
        let agents = workbench.backends.filter { $0.available && $0.needsLogin?.boolValue != true && $0.agent != AgentID.chat }
        async let counted = Self.readSessions(api)
        async let read = Self.readQuotas(api, agents: agents.map { ($0.agent, $0.label) }, previous: quotas)
        if let value = await counted, value != sessions { sessions = value; save() }
        if let value = await read, value != quotas { quotas = value; save() }
        guard !Task.isCancelled else { return }
        // Kept even when nothing changed (a server with no quotas whose count failed): the next launch then knows
        // there is nothing to hold a place for.
        if pending { save() }
        pending = false
    }

    private static func readSessions(_ api: RiffetApi) async -> Int64? {
        guard let query = try? NativeStatsSelection().query() else { return nil }
        let pairs = query.map { KotlinPair(first: $0.name as NSString, second: ($0.value ?? "") as NSString) }
        return try? await api.statsDashboard(query: pairs).summary.current.sessions
    }

    /// Each Agent's quota in the list's order; an Agent whose read failed keeps its `previous` row.
    private static func readQuotas(_ api: RiffetApi, agents: [(String, String)], previous: [Quota]) async -> [Quota]? {
        var found: [Quota] = []
        var answered = false
        await withTaskGroup(of: (Int, Quota?, Bool).self) { group in
            for (index, (agent, label)) in agents.enumerated() {
                group.addTask {
                    guard let usage = try? await api.agentUsage(agentId: agent, projectId: nil, profileId: nil, sessionId: nil, global: true) else { return (index, nil, false) }
                    guard let account = usage.account, let window = tightestWindow(account: account) else { return (index, nil, true) }
                    return (index, Quota(agent: agent, label: label, plan: planName(account: account), left: windowLeftLabel(window: window),
                                         leftPercent: Int(remainingPercent(used: window.usedPercent))), true)
                }
            }
            var ordered: [(Int, Quota)] = []
            for await (index, quota, ok) in group {
                answered = answered || ok
                if let quota { ordered.append((index, quota)) }
                else if !ok, let kept = previous.first(where: { $0.agent == agents[index].0 }) { ordered.append((index, kept)) }
            }
            found = ordered.sorted { $0.0 < $1.0 }.map(\.1)
        }
        return answered || agents.isEmpty ? found : nil
    }

    private static func stored() -> [Stored] {
        guard let data = AppStateDefaults.store.data(forKey: key), let list = try? JSONDecoder().decode([Stored].self, from: data) else { return [] }
        let oldest = Date().addingTimeInterval(-Double(BudgetsKt.MODEL_PICKER_BUDGET_STORED_MAX_AGE_MS) / 1000)
        return list.filter { $0.at >= oldest }
    }

    private func save() {
        let kept = Self.stored().filter { $0.server != server } + [Stored(server: server, at: Date(), sessions: sessions, quotas: quotas)]
        if let data = try? JSONEncoder().encode(Array(kept.suffix(Int(BudgetsKt.MODEL_PICKER_BUDGET_STORED_SCOPES)))) {
            AppStateDefaults.store.set(data, forKey: Self.key)
        }
    }
}
