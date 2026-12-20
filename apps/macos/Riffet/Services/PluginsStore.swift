import Foundation
import Observation
import RiffetKit

/// The current server's plugins, shared by every window.
///
/// MacHost owns the directory and refreshes it on integrations events and foregrounding.
/// This mirror also accepts the inventory returned to an editor on the same connection.
@MainActor
@Observable
final class PluginsStore {
    static let shared = PluginsStore()

    @ObservationIgnored private let subscriptions = FlowSubscriptions()

    private(set) var items: [PluginDescriptor] = []
    /// Changes with `items`; what is derived from the list (a project's types) is keyed on it.
    private(set) var revision = 0
    /// Plugin Agents' declared icons as paths (`/api/agent-icons/:id?format=paths`), only for Agents `items`
    /// declares one for; invalidated when the icon declarations or server change.
    private(set) var agentIcons: [String: IconPaths] = [:]
    @ObservationIgnored private var requestedIcons: Set<String> = []

    @ObservationIgnored private var api: RiffetApi?
    @ObservationIgnored private var generation = 0

    private init() {}

    /// A reconnect can change the grants even when the server address stays the same.
    func attach(api: RiffetApi, directory: PluginDirectoryStore) {
        detach()
        self.api = api
        subscriptions.observe(directory.state) { [weak self] state in
            guard let self, self.api === api, state.loaded, !state.loading, state.error == nil else { return }
            self.update(state.plugins, from: api)
        }
        directory.ensureLoaded()
    }

    func detach() {
        subscriptions.cancelAll()
        if !items.isEmpty { items = []; revision += 1 }
        generation += 1
        api = nil
        dropAgentIcons()
    }

    /// Reads a plugin Agent's icon once; a failed read is tried again after the list changes.
    func loadAgentIcon(_ id: String) async {
        guard let api, declaresIcon(id), requestedIcons.insert(id).inserted else { return }
        let generation = self.generation
        guard let icon = try? await api.agentIconPaths(agentId: id), generation == self.generation, declaresIcon(id) else { return }
        agentIcons[id] = icon
    }

    private func declaresIcon(_ id: String) -> Bool {
        items.contains { $0.declared?.agentBackends?.contains { $0.id == id && $0.icon?.svg != nil } == true }
    }

    private func dropAgentIcons() {
        if !agentIcons.isEmpty { agentIcons = [:] }
        requestedIcons = []
    }

    func update(_ loaded: [PluginDescriptor], from api: RiffetApi) {
        guard self.api === api, loaded != items else { return }
        // A toggle must not remove every Agent icon or reapply an unrelated theme.
        let before = items
        items = loaded
        revision += 1
        if before.filter({ $0.declared?.appearance != nil }) != loaded.filter({ $0.declared?.appearance != nil }) {
            AppearanceStore.shared.refresh()
        }
        let sources = loaded.filter { $0.declared?.agentBackends != nil }
        let sameIcons = before.filter { $0.declared?.agentBackends != nil }.elementsEqual(sources) {
            $0.id == $1.id && $0.version == $1.version && $0.source == $1.source &&
                $0.declared?.agentBackends == $1.declared?.agentBackends
        }
        if !sameIcons {
            generation += 1
            dropAgentIcons()
        }
    }
}
