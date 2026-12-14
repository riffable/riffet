import SwiftUI
import RiffetKit

/// 「Agent」 and 「模型提供商」 as a directory of the Agents (mobile.md §2.4「Agent 与模型提供商」): a row each, with the
/// Agent's mark, opening that Agent's page (`NativeProvidersView`), instead of a row of tabs too narrow for eight names.
/// Under 「Agent」 the default Agent is the choice above the list and each row's value is the provider its new sessions
/// use; under 「模型提供商」 it is how many providers the Agent has. A plugin's Agent opens its plugin's page.
struct NativeAgentDirectory: View {
    let workbench: Workbench
    let agentSettings: Bool
    @Environment(\.palette) private var palette
    /// Each Agent's providers, read once when the directory opens; Cursor keeps one gateway instead of a list.
    @State private var profiles: [NativeBackendId: [NativeBackendProfileSettings]] = [:]
    @State private var error: String?

    var body: some View {
        let agents = workbench.pickableAgents()
        // A plugin's Agent is set up on its plugin's page, not here (docs/design/plugin-clients.md §5.2).
        let pluginAgents = agentSettings ? agents.filter { AgentID.isPlugin($0.agent) } : []
        RiffetList {
            if agentSettings {
                Section {
                    RiffetPickerRow(title: String(localized: "默认 Agent", bundle: .riffet), options: agents.map { .init(id: $0.agent, title: workbench.agentLabel($0.agent)) },
                                    selection: Binding(get: { workbench.settings?.defaultAgent ?? agents.first?.agent ?? "" }, set: { next in Task { await saveDefaultAgent(next) } }))
                }
            }
            Section {
                ForEach(availableManagementBackends(workbench), id: \.self) { backend in
                    NavigationLink { NativeProvidersView(workbench: workbench, backend: backend, agentSettings: agentSettings) } label: {
                        AgentDirectoryLabel(agent: wireID(backend), title: managementBackendName(backend, workbench), value: value(backend))
                    }
                }
                ForEach(pluginAgents, id: \.agent) { entry in
                    let state = entry.available ? nil : entry.needsLogin?.boolValue == true
                        ? String(localized: "需要登录", bundle: .riffet) : String(localized: "不可用", bundle: .riffet)
                    if let plugin = workbench.plugins.plugin(declaringAgent: entry.agent) {
                        NavigationLink { PluginPageScreen(workbench: workbench, plugin: plugin) } label: {
                            AgentDirectoryLabel(agent: entry.agent, title: workbench.agentLabel(entry.agent), value: state)
                        }
                    } else {
                        AgentDirectoryLabel(agent: entry.agent, title: workbench.agentLabel(entry.agent), value: state)
                    }
                }
            } header: {
                if agentSettings { RiffetSectionTitle(String(localized: "Agent", bundle: .riffet)) }
            }
            RiffetNotice.section(.error, error)
        }
        .navigationTitle(agentSettings ? String(localized: "Agent", bundle: .riffet) : String(localized: "模型提供商", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
        .task(id: availableManagementBackends(workbench)) { await load() }
        .refreshable { await load() }
    }

    /// The wire id the Agent's mark is drawn by.
    private func wireID(_ backend: NativeBackendId) -> String {
        managementBackendEntry(backend, workbench)?.agent ?? backend.name.lowercased()
    }

    private func value(_ backend: NativeBackendId) -> String? {
        if backend == .cursor {
            // No provider list: the gateway's host when one is set.
            guard !agentSettings, let endpoint = workbench.settings?.cursorCli?.apiEndpoint, !endpoint.isEmpty else { return nil }
            return URL(string: endpoint)?.host ?? endpoint
        }
        guard let list = profiles[backend] else { return nil }
        if !agentSettings { return String(list.count) }
        let id = workbench.settings?.nativeBackendDefaults?[backend]?.profileId ?? list.first { $0.isDefault?.boolValue == true }?.id ?? list.first?.id
        return list.first { $0.id == id }?.name
    }

    private func load() async {
        guard let api = workbench.api else { return }
        var failure: String?
        for backend in availableManagementBackends(workbench) where backend != .cursor {
            do {
                let result = try await api.backendProfiles(backendId: backend)
                profiles[backend] = result.profiles
            } catch is CancellationError { return } catch { failure = failure ?? error.riffetMessage }
        }
        error = failure
    }

    private func saveDefaultAgent(_ next: String) async {
        do {
            guard let api = workbench.api else { return }
            let saved = try await api.updateSettings(body: AgentSettingsKt.defaultAgentUpdate(agent: next))
            workbench.store.applySavedSettings(settings: saved); error = nil
        } catch { self.error = error.riffetMessage }
    }
}

/// A row of the Agent directory: the Agent's mark on the settings tile, its name, the value at the end.
private struct AgentDirectoryLabel: View {
    let agent: String
    let title: String
    let value: String?
    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: RiffetMetrics.groupGap) {
            SettingsGlyphTile { AgentGlyph(agent: agent, size: RiffetMetrics.iconSlot * 3 / 5) }
            Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1).layoutPriority(1)
            Spacer(minLength: RiffetMetrics.floatingGap)
            if let value { Text(value).riffetFont(.body).foregroundStyle(palette.fg3).lineLimit(1) }
        }
        .accessibilityElement(children: .combine)
    }
}
