import Foundation
import Observation
import SwiftUI
import UIKit
import RiffetKit

/// An Agent is named by its raw wire id: a built-in id such as `claude`, or a plugin's such as `acme.gemini`
/// (docs/design/plugin-clients.md §5.1). `NativeBackendId` only holds the built-ins; for a plugin's Agent the
/// typed field carries a stand-in, so nothing that may meet one reads it.
enum AgentID {
    static let chat = "chat"
    static func builtin(_ id: String) -> NativeBackendId? { AgentIds.shared.builtin(raw: id) }
    static func wire(_ id: NativeBackendId) -> String { AgentIds.shared.wire(id: id) }
    static func isPlugin(_ id: String) -> Bool { AgentIds.shared.isPlugin(raw: id) }
    /// Drafts written before plugin Agents kept the Kotlin constant name (`CLAUDE`); a wire id is kept as it is.
    static func normalized(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let lower = raw.lowercased()
        return builtin(lower) != nil ? lower : raw
    }
}

extension Session {
    /// The wire id of the Agent this conversation runs on; empty for a row that names none.
    var agentID: String { agent ?? "" }
}

/// The plugin state of the entry server, mirrored from the shared `PluginServer` (docs/design/plugin-clients.md §5.1):
/// the Agent roster (names and icons for any Agent id), the plugin directory, open approvals and Agent icon paths.
/// Nothing here polls; the stores read when asked and again when the server's lists stream says so.
@MainActor @Observable
final class PluginState {
    @ObservationIgnored private let subscriptions = FlowSubscriptions()
    @ObservationIgnored private var serverSubscriptions = FlowSubscriptions()
    private(set) var server: PluginServer?
    /// The entry server's Agent roster.
    var roster: AgentRoster? { rosters[""] }
    /// Each server's roster by server id (`""` the entry server); a linked server's is read once something of it is drawn.
    private(set) var rosters: [String: AgentRoster] = [:]
    @ObservationIgnored private var hub: PluginHub?
    @ObservationIgnored private var watched: Set<String> = []
    private(set) var directory = PluginDirectoryState(plugins: [], loaded: false, loading: false, error: nil)
    private(set) var speechPlugin: PluginDescriptor?
    /// Every open approval on every server whose approvals are read, oldest first; expired ones already left out.
    private(set) var allApprovals: [ServerApproval] = []
    private var approvalStates: [String: PluginApprovalsState] = [:]
    @ObservationIgnored private var approvalServers: Set<String> = []
    private var agentIcons: [String: IconPaths] = [:]
    private(set) var agentIconsVersion = 0
    private var viewIcons: [String: IconPaths] = [:]
    private var pluginIcons: [String: UIImage] = [:]
    @ObservationIgnored private var requested: Set<String> = []
    @ObservationIgnored private var hubGeneration = 0

    init(host: IOSHost) {
        subscriptions.observe(host.plugins) { [weak self] hub in self?.attach(hub) }
    }

    func close() {
        subscriptions.cancelAll()
        serverSubscriptions.cancelAll()
    }

    private func attach(_ hub: PluginHub?) {
        serverSubscriptions.cancelAll()
        serverSubscriptions = FlowSubscriptions()
        hubGeneration &+= 1
        agentIcons = [:]; viewIcons = [:]; pluginIcons = [:]; requested = []; rosters = [:]; watched = []
        allApprovals = []; approvalStates = [:]; approvalServers = []
        self.hub = hub
        speechPlugin = nil
        guard let hub else { server = nil; return }
        let server = hub.server(serverId: "")
        self.server = server
        watch("")
        serverSubscriptions.observe(server.plugins.state) { [weak self] state in
            guard let self else { return }
            // A changed directory may come with changed icons; the shared cache already dropped them.
            if self.directory.plugins != state.plugins {
                self.agentIcons = [:]; self.viewIcons = [:]; self.pluginIcons = [:]; self.requested = []; self.agentIconsVersion &+= 1
                PluginIconImages.clearCache()
            }
            self.directory = state
            self.speechPlugin = state.plugins.first { $0.replyOutput != nil }
        }
        serverSubscriptions.observe(hub.allApprovals) { [weak self] in self?.allApprovals = $0 }
        watchApprovals("")
        server.agents.ensureLoaded()
        server.plugins.ensureLoaded()
    }

    // MARK: Agents

    /// Reads [serverID]'s roster once and keeps it current; the entry server's is watched from the start.
    func watch(_ serverID: String) {
        guard let hub, watched.insert(serverID).inserted else { return }
        let agents = hub.server(serverId: serverID).agents
        serverSubscriptions.observe(agents.state) { [weak self] state in self?.rosters[serverID] = state.roster }
        agents.ensureLoaded()
    }

    /// The name of [id] on [serverID], the server the Agent runs on.
    func label(_ id: String, serverID: String = "") -> String {
        if id == AgentID.chat { return String(localized: "快速对话", bundle: .riffet) }
        return rosters[serverID]?.label(id: id) ?? AgentRoster.companion.fallbackAgentName(id: id)
    }
    func iconKind(_ id: String) -> AgentIconKind {
        if let roster { return roster.iconKind(id: id) }
        return AgentID.builtin(id) != nil ? .builtin : .none
    }
    /// The plugin that declares the Agent [id], for the row that opens its page.
    func plugin(declaringAgent id: String) -> PluginDescriptor? {
        directory.plugins.first { $0.declared?.agentBackends?.contains { $0.id == id } == true }
    }
    /// The SF Symbol a plugin's Agent declares as a hint, else the generic one (as on the Mac).
    func agentSymbol(_ id: String) -> String {
        for plugin in directory.plugins {
            if let symbol = plugin.declared?.agentBackends?.first(where: { $0.id == id })?.icon?.sfSymbol { return symbol }
        }
        return AgentGlyph.genericSymbol
    }
    func agentIcon(_ id: String, serverID: String = "") -> IconPaths? { agentIcons[serverID + "|" + id] }
    func viewIcon(_ id: String) -> IconPaths? { viewIcons[id] }
    func pluginIcon(_ plugin: PluginDescriptor, serverID: String = "") -> UIImage? {
        pluginIcons[Self.pluginIconKey(plugin, serverID: serverID)]
    }

    private static func pluginIconKey(_ plugin: PluginDescriptor, serverID: String) -> String {
        "\(serverID)|\(plugin.id)|\(plugin.version ?? "")"
    }

    /// Fetches and renders a plugin's package `icon.svg` from the server it lives on.
    func loadPluginIcon(_ plugin: PluginDescriptor, serverID: String = "", scale: CGFloat) async {
        guard plugin.icon?.svg != nil, !plugin.rejected else { return }
        let key = Self.pluginIconKey(plugin, serverID: serverID)
        let requestKey = "plugin:" + key
        let startedAt = hubGeneration
        guard let hub, pluginIcons[key] == nil, requested.insert(requestKey).inserted else { return }
        guard let bytes = try? await hub.server(serverId: serverID).icons.pluginIcon(id: plugin.id, version: plugin.version) else {
            if hubGeneration == startedAt && Task.isCancelled { requested.remove(requestKey) }
            return
        }
        guard hubGeneration == startedAt else { return }
        let data = dataFromByteArray(bytes: bytes) as Data
        if let image = await PluginIconImages.image(key: key, data: data, scale: scale) {
            if hubGeneration == startedAt { pluginIcons[key] = image }
        } else if hubGeneration == startedAt && Task.isCancelled {
            requested.remove(requestKey)
        }
    }

    /// Fetches a plugin Agent's icon from the server it runs on: two servers may give one id different plugins.
    func loadAgentIcon(_ id: String, serverID: String = "") async {
        let key = serverID + "|" + id
        guard let hub, AgentID.isPlugin(id), agentIcons[key] == nil, requested.insert("agent:" + key).inserted else { return }
        watch(serverID)
        if let icon = try? await hub.server(serverId: serverID).icons.agentIcon(id: id) {
            agentIcons[key] = icon
            agentIconsVersion &+= 1
        }
    }
    func loadViewIcon(_ id: String) async {
        guard let server, viewIcons[id] == nil, requested.insert("view:" + id).inserted else { return }
        if let icon = try? await server.icons.viewIcon(id: id) { viewIcons[id] = icon }
    }

    // MARK: Approvals

    /// Reads [serverID]'s approvals and keeps them current; they join [allApprovals]. Linked servers are added as the
    /// server list names them (`syncApprovalServers`).
    func watchApprovals(_ serverID: String) {
        guard let hub, approvalServers.insert(serverID).inserted else { return }
        let store = hub.server(serverId: serverID).approvals
        serverSubscriptions.observe(store.state) { [weak self] in self?.approvalStates[serverID] = $0 }
        store.ensureLoaded()
    }
    func syncApprovalServers(_ serverIDs: [String]) { serverIDs.forEach(watchApprovals) }
    /// What one server's approval store holds: whether it has read, what it is deciding and the last outcome.
    func approvalState(_ serverID: String) -> PluginApprovalsState? { approvalStates[serverID] }
    func approval(serverID: String, key: String) -> PluginApproval? {
        allApprovals.first { $0.serverId == serverID && $0.approval.key == key }?.approval
    }
    func decide(serverID: String, _ approval: PluginApproval, action: String) { hub?.decide(serverId: serverID, approval: approval, actionId: action) }
    func consumeOutcome(serverID: String) { hub?.server(serverId: serverID).approvals.consumeOutcome() }
    func refreshApprovals(serverID: String) { hub?.server(serverId: serverID).approvals.refresh() }
}

private struct PluginStateKey: EnvironmentKey {
    static let defaultValue: PluginState? = nil
}

extension EnvironmentValues {
    /// The open server's plugin state, for views that draw an Agent or plugin by id.
    var pluginState: PluginState? {
        get { self[PluginStateKey.self] }
        set { self[PluginStateKey.self] = newValue }
    }
}
