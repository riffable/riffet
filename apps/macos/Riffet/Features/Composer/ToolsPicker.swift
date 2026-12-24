import SwiftUI
import RiffetKit

/// What the picker reads (paired phones, the MCP servers and skills a launch loads) and, on the
/// new-conversation page, what it has picked. `ToolsPicker.tsx` is the reference.
@MainActor @Observable
final class ToolsPickerModel {
    private static let lastKey = "riffet.tool-groups.last"
    private static let serverKey = "riffet.tool-groups.servers"
    /// Mirrors `TOOL_PICKER_BUDGET.rememberedProjects` in packages/contracts/src/budgets.ts.
    private static let rememberedProjects = 32
    /// The scope of conversations without a project.
    static let projectlessScope = "(projectless)"
    private static let loadedFresh: TimeInterval = 60

    static let devicePrefix = "device:"
    static let serverPrefix = "server:"
    static let agentCallGroup = "riffet.agents"
    static let sessionMessageGroup = "riffet.sessions"

    var phones: [PublicDevice] = []
    var devicesLoaded = false
    var loaded: LoadedExtensions?
    var loadingExtensions = false
    var loadFailed = false
    private(set) var loadedKey: String?
    private var loadedAt = Date.distantPast
    private let remembersLastPick: Bool
    /// Where the linked servers picked here are remembered: the project id, or `projectlessScope`.
    private var scope: String?

    /// The new-conversation page's pick; an open conversation keeps its own on the session.
    private(set) var groups: [String]
    private(set) var off: [String] = []
    private var offScope = ""

    init(remember: Bool = true) {
        self.remembersLastPick = remember
        self.groups = remember ? Self.remembered() : []
    }

    private static func remembered() -> [String] {
        (AppStateDefaults.stringArray(forKey: lastKey) ?? []).filter(isRememberable)
    }

    /// Phones (`device:<id>`), explicitly mounted linked servers (`server:<id>`), plugin tool groups
    /// (`<pluginId>/<name>`, docs/BROWSER.md §2), calling any Agent and messaging any conversation.
    static func isPickable(_ id: String) -> Bool {
        id.hasPrefix(devicePrefix)
            || id.hasPrefix(serverPrefix)
            || isPluginGroup(id)
            || id == agentCallGroup
            || id == sessionMessageGroup
    }

    /// `server:*` grants are remembered per project (`rememberServers`), not in the general last pick.
    static func isRememberable(_ id: String) -> Bool {
        isPickable(id) && !id.hasPrefix(serverPrefix)
    }

    private static func serverPicks() -> [(scope: String, groups: [String])] {
        guard let data = AppStateDefaults.data(forKey: serverKey),
              let parsed = try? JSONDecoder().decode([String: [String]].self, from: data) else { return [] }
        let order = AppStateDefaults.stringArray(forKey: serverKey + ".order") ?? []
        let ranked = order.filter { parsed[$0] != nil } + parsed.keys.filter { !order.contains($0) }.sorted()
        return ranked.map { ($0, (parsed[$0] ?? []).filter { $0.hasPrefix(serverPrefix) }) }
    }

    /// Keeps the linked servers last picked in `scope`; the scopes picked longest ago are forgotten first.
    static func rememberServers(_ groups: [String], scope: String) {
        var picks = serverPicks().filter { $0.scope != scope }
        let servers = groups.filter { $0.hasPrefix(serverPrefix) }
        if !servers.isEmpty { picks.append((scope, servers)) }
        picks = Array(picks.suffix(rememberedProjects))
        if picks.isEmpty {
            AppStateDefaults.removeObject(forKey: serverKey)
            AppStateDefaults.removeObject(forKey: serverKey + ".order")
        } else if let data = try? JSONEncoder().encode(Dictionary(uniqueKeysWithValues: picks.map { ($0.scope, $0.groups) })) {
            AppStateDefaults.set(data, forKey: serverKey)
            AppStateDefaults.set(picks.map(\.scope), forKey: serverKey + ".order")
        }
    }

    private static func rememberedServers(scope: String) -> [String] {
        serverPicks().first { $0.scope == scope }?.groups ?? []
    }

    /// The new-conversation page's project changed: it starts with that project's last servers.
    func useScope(_ next: String?) {
        guard remembersLastPick, next != scope else { return }
        scope = next
        groups = groups.filter { !$0.hasPrefix(Self.serverPrefix) } + (next.map(Self.rememberedServers) ?? [])
    }

    static func isPluginGroup(_ id: String) -> Bool {
        !id.hasPrefix(devicePrefix) && !id.hasPrefix(serverPrefix) && id.contains("/") && id.contains(".")
    }

    func setGroups(_ next: [String]) {
        groups = next
        if remembersLastPick {
            AppStateDefaults.set(next.filter(Self.isRememberable), forKey: Self.lastKey)
            if let scope { Self.rememberServers(next, scope: scope) }
        }
    }

    /// The tool groups of the plugins that are on, plus any `value` names whose plugin is off now (so the pick can be cleared).
    static func pluginGroups(_ value: [String]) -> [(id: String, name: String, off: Bool)] {
        PluginsStore.shared.items.flatMap { plugin in
            (plugin.declared?.agentTools ?? []).compactMap { group in
                plugin.enabled || value.contains(group.id) ? (group.id, localizedText(group.title, fallback: group.id), !plugin.enabled) : nil
            }
        }
    }

    /// Linked servers a local conversation may mount: online, compatible peers that allow outbound
    /// operation, plus any already selected in `value` so they can still be cleared.
    static func linkableServers(
        _ servers: [ServerInfo],
        linkedStatus: [String: LinkedServerStatus],
        value: [String],
        enabled: Bool
    ) -> [ServerInfo] {
        guard enabled else { return [] }
        let selected = Set(value.filter { $0.hasPrefix(serverPrefix) })
        return servers.filter { item in
            guard !item.isSelf else { return false }
            return isServerUsable(item, linkedStatus: linkedStatus) || selected.contains(serverGroup(item.id))
        }
    }

    static func isServerUsable(_ server: ServerInfo, linkedStatus: [String: LinkedServerStatus]) -> Bool {
        !server.isSelf && server.online && linkedStatus[server.id] != .offline && server.compatible && server.outbound
    }

    /// Switched-off items belong to one conversation setup: another agent, provider or project starts clean.
    func setOff(_ next: [String], scope: String) {
        offScope = scope
        off = next
    }

    func offItems(scope: String) -> [String] { offScope == scope ? off : [] }

    func loadDevices(api: RiffetApi?) async {
        guard let api else { return }
        if let devices = try? await api.devices() {
            phones = devices
            devicesLoaded = true
        }
    }

    func loadExtensions(api: RiffetApi?, agent: String, profileId: String?, projectId: String?, sessionId: String?, key: String, force: Bool = false) async {
        guard let api, let projectId else { return }
        if !force, loadedKey == key, loaded != nil, Date().timeIntervalSince(loadedAt) < Self.loadedFresh { return }
        if loadedKey != key { loaded = nil }
        loadedKey = key
        loadingExtensions = true
        loadFailed = false
        defer { if loadedKey == key { loadingExtensions = false } }
        do {
            let result = try await api.loadedAgentExtensions(agentId: agent, profileId: profileId, projectId: projectId, sessionId: sessionId)
            guard loadedKey == key else { return }
            loaded = result
            loadedAt = Date()
        } catch {
            guard loadedKey == key else { return }
            if loaded == nil { loadFailed = true }
        }
    }

    /// The phones a conversation can be given: online and allowing control, plus any already picked.
    func controllable(_ value: [String]) -> [PublicDevice] {
        phones.filter { $0.platform != nil && (($0.allowControl && $0.online) || value.contains(Self.group($0.id))) }
    }

    static func group(_ deviceId: String) -> String { "\(devicePrefix)\(deviceId)" }
    static func serverGroup(_ serverId: String) -> String { "\(serverPrefix)\(serverId)" }

    /// What a new conversation is created with: nil where the picker is not offered.
    func creation(
        capabilities: NativeBackendCapabilities?,
        agent: String,
        projectId: String?,
        scope: String,
        servers: [ServerInfo] = [],
        linkedStatus: [String: LinkedServerStatus] = [:],
        allowAgents: Bool = true,
        allowLocalTools: Bool = true,
        allowServers: Bool = false,
        groups overrideGroups: [String]? = nil,
        keepSelectedServers: Bool = false
    ) -> (groups: [String]?, off: [String]?) {
        guard let capabilities else { return (nil, nil) }
        let source = overrideGroups ?? groups
        let usablePlugins = allowLocalTools ? Set(Self.pluginGroups([]).map(\.id)) : []
        let linked = Self.linkableServers(servers, linkedStatus: linkedStatus, value: source, enabled: allowLocalTools && allowServers)
        let usableServers = Set(linked.filter { Self.isServerUsable($0, linkedStatus: linkedStatus) }.map { Self.serverGroup($0.id) })
        let listedServers = Set(linked.map { Self.serverGroup($0.id) })
        let pickedGroups = capabilities.supportsRiffetTools
            ? source.filter { id in
                usablePlugins.contains(id)
                    || (allowLocalTools && phones.contains { Self.group($0.id) == id && $0.platform != nil && $0.allowControl && $0.online })
                    || usableServers.contains(id)
                    || (keepSelectedServers && listedServers.contains(id))
                    || (allowAgents && (id == Self.agentCallGroup || id == Self.sessionMessageGroup))
            }
            : nil
        let offered = Self.toggles(capabilities, agent: agent, projectId: projectId) != nil
        let items = offered ? offItems(scope: scope) : []
        return (pickedGroups, items.isEmpty ? nil : items)
    }

    static func toggles(_ capabilities: NativeBackendCapabilities, agent: String, projectId: String?) -> ExtensionToggles? {
        guard projectId != nil, builtinBackend(agent) != nil, let toggles = capabilities.extensionToggles, toggles.mcp || toggles.skills else { return nil }
        return toggles
    }
}

/// Where a composer's + button finds the skills-and-tools rows: the picker in its controls publishes
/// them here and draws no button of its own, and the + button shows them as a submenu.
@MainActor @Observable
final class ComposerToolsSlot {
    /// Builds the rows when the + menu opens; nil when the controls offer nothing.
    @ObservationIgnored private(set) var entries: (() -> [NativeMenuEntry])?
    /// Re-reads the phones and extensions, for the next time the menu opens.
    @ObservationIgnored private(set) var refresh: (() -> Void)?
    private(set) var offered = false
    /// The picker that last published: another one leaving (a conversation switch) does not clear it.
    @ObservationIgnored private var owner: UUID?

    func publish(_ entries: (() -> [NativeMenuEntry])?, refresh: (() -> Void)?, owner: UUID) {
        guard refresh != nil || entries != nil || self.owner == owner || self.owner == nil else { return }
        self.owner = refresh != nil || entries != nil ? owner : nil
        self.entries = entries
        self.refresh = refresh
        if offered != (entries != nil) { offered = entries != nil }
    }
}

extension EnvironmentValues {
    @Entry var composerToolsSlot: ComposerToolsSlot?
}

/// One workbench conversation rule matched to the current session, toggled off via `rule:<id>` in `extensionsOff`.
struct RulePickItem: Equatable, Identifiable {
    let id: String
    let name: String
    let reason: String

    static func matchReason(_ rule: ConversationRule) -> String {
        let match = rule.match
        if let models = match.models, !models.isEmpty { return models.joined(separator: ", ") }
        if match.profiles?.isEmpty == false || match.agents?.isEmpty == false { return String(localized: "指定配置") }
        if match.directories?.isEmpty == false { return String(localized: "指定目录") }
        if match.origins?.isEmpty == false { return String(localized: "指定来源") }
        return String(localized: "全局")
    }
}

/// Which paired phones the agent may control, and which MCP servers, skills and conversation rules it keeps;
/// Riffet's own tools need no pick. Inside a composer the rows go to its + menu (`ComposerToolsSlot`);
/// elsewhere the picker is a button of its own.
struct ToolsPicker: View {
    private enum ChangeKind { case none, rules, launch }

    let model: ToolsPickerModel
    let api: RiffetApi?
    let capabilities: NativeBackendCapabilities
    let agent: String
    let profileId: String?
    let projectId: String?
    var sessionId: String? = nil
    var servers: [ServerInfo] = []
    var linkedStatus: [String: LinkedServerStatus] = [:]
    /// Offers letting this conversation call other Agents and message other conversations.
    var allowAgents = false
    /// Entry-server phones and plugin tools apply only to local conversations; disabled for remote ones.
    var allowLocalTools = true
    /// Local conversations may mount linked servers; disabled on remote conversations to prevent chaining.
    var allowServers = false
    let groups: [String]
    let off: [String]
    /// Workbench conversation rules matched to the current session context.
    var rules: [RulePickItem] = []
    /// Shown under the rows when launch-level options (tools, MCP, skills) apply at the next idle restart.
    var note: String?
    /// Shown under the rows when only conversation rules changed.
    var ruleNote: String? = nil
    /// Opens Web settings on the conversation rules section.
    var onManageRules: (() -> Void)? = nil
    /// Surfaced inline inside the popover when saving a toggle failed.
    var error: String? = nil
    let setGroups: ([String]) -> Void
    let setOff: ([String]) -> Void

    @Environment(\.palette) private var palette
    @Environment(\.composerToolsSlot) private var slot
    @State private var open = false
    @State private var changedKind: ChangeKind = .none
    @State private var slotOwner = UUID()

    private static let mcp = ExtensionsOff.shared.MCP_PREFIX
    private static let skill = ExtensionsOff.shared.SKILL_PREFIX
    private static let rule = ExtensionsOff.shared.RULE_PREFIX

    private var toggles: ExtensionToggles? { ToolsPickerModel.toggles(capabilities, agent: agent, projectId: projectId) }
    private var allowAgentCalls: Bool { allowAgents && capabilities.supportsRiffetTools }
    private var phones: [PublicDevice] { allowLocalTools && capabilities.supportsRiffetTools ? model.controllable(groups) : [] }
    private var linkedServers: [ServerInfo] {
        allowLocalTools && capabilities.supportsRiffetTools
            ? ToolsPickerModel.linkableServers(servers, linkedStatus: linkedStatus, value: groups, enabled: allowServers)
            : []
    }
    private var pluginGroups: [(id: String, name: String, off: Bool)] {
        allowLocalTools && capabilities.supportsRiffetTools ? ToolsPickerModel.pluginGroups(groups) : []
    }

    private func canEnable(_ group: String) -> Bool {
        if group == ToolsPickerModel.agentCallGroup || group == ToolsPickerModel.sessionMessageGroup {
            return allowAgentCalls
        }
        guard allowLocalTools && capabilities.supportsRiffetTools else { return false }
        if group.hasPrefix(ToolsPickerModel.serverPrefix) {
            return allowServers && linkedServers.contains {
                ToolsPickerModel.serverGroup($0.id) == group && ToolsPickerModel.isServerUsable($0, linkedStatus: linkedStatus)
            }
        }
        if group.hasPrefix(ToolsPickerModel.devicePrefix) {
            return phones.contains { ToolsPickerModel.group($0.id) == group && $0.allowControl && $0.online }
        }
        if ToolsPickerModel.isPluginGroup(group) {
            return pluginGroups.contains { $0.id == group && !$0.off }
        }
        return false
    }

    /// `groups` with `group` switched; a phone, server or plugin group that is gone is dropped with the change.
    private func switched(_ group: String, on: Bool) -> [String] {
        var seen = Set<String>()
        var kept: [String] = []
        for id in groups where id != group && seen.insert(id).inserted {
            let valid = id == ToolsPickerModel.agentCallGroup
                || id == ToolsPickerModel.sessionMessageGroup
                || (id.hasPrefix(ToolsPickerModel.devicePrefix) && (!allowLocalTools || !model.devicesLoaded || phones.contains { ToolsPickerModel.group($0.id) == id }))
                || linkedServers.contains { ToolsPickerModel.serverGroup($0.id) == id }
                || (ToolsPickerModel.isPluginGroup(id) && (!allowLocalTools || pluginGroups.contains { $0.id == id }))
            if valid { kept.append(id) }
        }
        guard on else { return kept }
        return canEnable(group) ? kept + [group] : kept
    }

    private func deviceStatus(_ device: PublicDevice) -> String? {
        if !device.online { return String(localized: "离线") }
        return device.allowControl ? nil : String(localized: "已停用")
    }

    private func serverStatus(_ server: ServerInfo) -> String? {
        let online = server.online && linkedStatus[server.id] != .offline
        if !online { return String(localized: "离线") }
        if !server.compatible { return String(localized: "版本不兼容") }
        if !server.outbound { return String(localized: "未允许") }
        return nil
    }

    private func serverAlias(_ server: ServerInfo) -> String? {
        guard let alias = server.alias, !alias.isEmpty, alias != server.name else { return nil }
        return alias
    }

    private var extensionKey: String { "\(agent)|\(profileId ?? "")|\(projectId ?? "")|\(sessionId ?? "")" }
    private var loadKey: String { "\(extensionKey)|\(allowLocalTools)|\(toggles != nil)" }
    private var loaded: LoadedExtensions? { model.loadedKey == extensionKey ? model.loaded : nil }

    private func rows(_ listed: [String]?, prefix: String) -> [String] {
        var names = listed ?? []
        for item in off where item.hasPrefix(prefix) && !names.contains(String(item.dropFirst(prefix.count))) { names.append(String(item.dropFirst(prefix.count))) }
        return names
    }

    private var mcpRows: [String] { toggles?.mcp == true ? rows(loaded?.mcp.map(\.name), prefix: Self.mcp) : [] }
    private var skillRows: [String] { toggles?.skills == true ? rows(loaded?.skills.map(\.name), prefix: Self.skill) : [] }
    private var hasLaunchSections: Bool { allowAgentCalls || !phones.isEmpty || !linkedServers.isEmpty || !pluginGroups.isEmpty || !mcpRows.isEmpty || !skillRows.isEmpty }
    private var offered: Bool { hasLaunchSections || !rules.isEmpty }

    private var summary: String {
        let phonePicks = allowLocalTools ? groups.filter { $0.hasPrefix(ToolsPickerModel.devicePrefix) } : []
        let phoneCount = !allowLocalTools ? 0 : (phones.isEmpty ? (model.devicesLoaded ? 0 : phonePicks.count) : phones.filter { groups.contains(ToolsPickerModel.group($0.id)) }.count)
        let serverCount = linkedServers.filter { groups.contains(ToolsPickerModel.serverGroup($0.id)) }.count
        let pluginCount = pluginGroups.filter { !$0.off && groups.contains($0.id) }.count
        let agentCount = allowAgentCalls
            ? [ToolsPickerModel.agentCallGroup, ToolsPickerModel.sessionMessageGroup].filter { groups.contains($0) }.count
            : 0
        let count = phoneCount + serverCount + pluginCount + agentCount
        let ruleIds = Set(rules.map { Self.rule + $0.id })
        let offCount = off.filter { item in
            (toggles?.mcp == true && item.hasPrefix(Self.mcp))
                || (toggles?.skills == true && item.hasPrefix(Self.skill))
                || ruleIds.contains(item)
        }.count
        let parts = [count > 0 ? String(localized: "\(count) 项") : "", offCount > 0 ? String(localized: "已关 \(offCount)") : ""].filter { !$0.isEmpty }
        return parts.isEmpty ? String(localized: "默认") : parts.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if let slot {
                // Nothing to draw: the rows are handed to the + button whenever they change.
                Color.clear.frame(width: 0, height: 0)
                    .onAppear { publish(slot) }
                    .onChange(of: publishKey) { publish(slot) }
                    .onDisappear { slot.publish(nil, refresh: nil, owner: slotOwner) }
            } else if offered {
                button
            }
        }
        .task(id: loadKey) { await reload() }
        .onChange(of: open) { _, isOpen in
            guard isOpen else { return }
            changedKind = .none
            Task { await reload() }
        }
    }

    private func reload(force: Bool = false) async {
        if allowLocalTools && capabilities.supportsRiffetTools { await model.loadDevices(api: api) }
        if !Task.isCancelled, toggles != nil { await model.loadExtensions(api: api, agent: agent, profileId: profileId, projectId: projectId, sessionId: sessionId, key: extensionKey, force: force) }
    }

    /// Everything the menu rows show: a change republishes them.
    private var publishKey: [String] {
        phones.map { "\($0.id)|\($0.name)|\($0.online)|\($0.allowControl)" }
            + linkedServers.map { "\($0.id)|\($0.name)|\($0.alias ?? "")|\($0.online)|\($0.compatible)|\($0.outbound)|\(linkedStatus[$0.id] == .offline ? "offline" : "")" }
            + pluginGroups.map { "\($0.id)|\($0.name)|\($0.off)" }
            + rules.map { "\($0.id)|\($0.name)|\($0.reason)" }
            + groups + off + mcpRows + ["|"] + skillRows
            + [loadKey, note ?? "", ruleNote ?? "", "\(onManageRules != nil)", "\(capabilities.supportsRiffetTools)", "\(allowAgentCalls)", "\(allowLocalTools)", "\(allowServers)", "\(model.devicesLoaded)", "\(model.loadingExtensions)", "\(model.loadFailed)", "\(loaded == nil)"]
    }

    private func publish(_ slot: ComposerToolsSlot) {
        let loading = toggles != nil && model.loadingExtensions && loaded == nil
        let failed = toggles != nil && model.loadFailed
        let refresh: (() -> Void)? = (allowLocalTools && capabilities.supportsRiffetTools) || toggles != nil ? { Task { await reload() } } : nil
        if offered || loading || failed {
            let entries = menuEntries(loading: loading, failed: failed)
            slot.publish({ entries }, refresh: refresh, owner: slotOwner)
        } else {
            slot.publish(nil, refresh: refresh, owner: slotOwner)
        }
    }

    private func menuEntries(loading: Bool, failed: Bool) -> [NativeMenuEntry] {
        var entries: [NativeMenuEntry] = []
        if allowAgentCalls {
            let callOn = groups.contains(ToolsPickerModel.agentCallGroup)
            entries.append(.item(String(localized: "调用其他 Agent"), checked: callOn) {
                setGroups(switched(ToolsPickerModel.agentCallGroup, on: !callOn))
            })
            let messageOn = groups.contains(ToolsPickerModel.sessionMessageGroup)
            entries.append(.item(String(localized: "给其他会话发消息"), checked: messageOn) {
                setGroups(switched(ToolsPickerModel.sessionMessageGroup, on: !messageOn))
            })
        }
        for group in pluginGroups {
            let on = groups.contains(group.id)
            entries.append(.item(group.name, subtitle: group.off ? String(localized: "已停用") : nil, checked: on, enabled: on || !group.off) {
                setGroups(switched(group.id, on: !on))
            })
        }
        if !phones.isEmpty { entries.append(.header(String(localized: "设备"))) }
        for device in phones {
            let group = ToolsPickerModel.group(device.id)
            let on = groups.contains(group)
            let usable = device.allowControl && device.online
            entries.append(.item(String(localized: "控制 \(device.name)"), subtitle: deviceStatus(device), checked: on, enabled: on || usable) {
                setGroups(switched(group, on: !on))
            })
        }
        if !linkedServers.isEmpty { entries.append(.header(String(localized: "互联机器"))) }
        for server in linkedServers {
            let group = ToolsPickerModel.serverGroup(server.id)
            let on = groups.contains(group)
            let usable = ToolsPickerModel.isServerUsable(server, linkedStatus: linkedStatus)
            entries.append(.item(server.name, subtitle: serverStatus(server) ?? serverAlias(server), checked: on, enabled: on || usable) {
                guard on || usable else { return }
                setGroups(switched(group, on: !on))
            })
        }
        if !mcpRows.isEmpty { entries.append(.header("MCP")) }
        for name in mcpRows {
            let item = Self.mcp + name
            let on = !off.contains(item)
            entries.append(.item(name, checked: on) { toggleExtension(item, on: !on) })
        }
        if !skillRows.isEmpty { entries.append(.header("Skills")) }
        for name in skillRows {
            let item = Self.skill + name
            let on = !off.contains(item)
            entries.append(.item(name, checked: on) { toggleExtension(item, on: !on) })
        }
        if !rules.isEmpty {
            if !entries.isEmpty { entries.append(.separator) }
            entries.append(.header(String(localized: "对话规则")))
            for rule in rules {
                let item = Self.rule + rule.id
                let on = !off.contains(item)
                entries.append(.item(rule.name, subtitle: rule.reason, checked: on) { toggleRule(rule.id, on: !on) })
            }
            if let onManageRules {
                entries.append(.item(String(localized: "管理规则…"), symbol: "slider.horizontal.3", action: onManageRules))
            }
        }
        if loading { entries.append(.item(String(localized: "加载中…"), enabled: false) {}) }
        if failed {
            entries.append(.item(String(localized: "无法读取技能与工具"), enabled: false) {})
            entries.append(.item(String(localized: "重试")) { Task { await reload(force: true) } })
        }
        let menuFootnote = hasLaunchSections ? note : (ruleNote ?? note)
        if let menuFootnote, offered {
            entries.append(.separator)
            entries.append(.item(menuFootnote, symbol: "arrow.clockwise", enabled: false) {})
        }
        return entries
    }

    private var button: some View {
        Button { open.toggle() } label: {
            Image(icon: "puzzlepiece.extension")
        }
        .buttonStyle(IconButtonStyle(size: 26, active: open))
        .tip(Text("技能与工具") + Text(verbatim: " · \(summary)"))
        .accessibilityLabel("技能与工具")
        .accessibilityValue(summary)
        .stylePopover(isPresented: $open, arrowEdge: .top) { panel }
    }

    private var shownPanelNote: String? {
        switch changedKind {
        case .launch: note
        case .rules: ruleNote ?? note
        case .none: hasLaunchSections ? note : (ruleNote ?? note)
        }
    }

    private var panel: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if allowAgentCalls {
                    row(String(localized: "调用其他 Agent"), on: groups.contains(ToolsPickerModel.agentCallGroup), trailing: nil) { on in
                        markChanged(.launch)
                        setGroups(switched(ToolsPickerModel.agentCallGroup, on: on))
                    }
                    row(String(localized: "给其他会话发消息"), on: groups.contains(ToolsPickerModel.sessionMessageGroup), trailing: nil) { on in
                        markChanged(.launch)
                        setGroups(switched(ToolsPickerModel.sessionMessageGroup, on: on))
                    }
                }
                ForEach(pluginGroups, id: \.id) { group in
                    let on = groups.contains(group.id)
                    row(group.name, on: on, trailing: group.off ? String(localized: "已停用") : nil, enabled: on || !group.off) { next in
                        markChanged(.launch)
                        setGroups(switched(group.id, on: next))
                    }
                }
                if !phones.isEmpty { header("设备") }
                ForEach(phones, id: \.id) { device in
                    let group = ToolsPickerModel.group(device.id)
                    let on = groups.contains(group)
                    let usable = device.allowControl && device.online
                    row(String(localized: "控制 \(device.name)"), on: on, trailing: deviceStatus(device), enabled: on || usable) { next in
                        markChanged(.launch)
                        setGroups(switched(group, on: next))
                    }
                }
                if !linkedServers.isEmpty { header("互联机器") }
                ForEach(linkedServers, id: \.id) { server in
                    let group = ToolsPickerModel.serverGroup(server.id)
                    let on = groups.contains(group)
                    let usable = ToolsPickerModel.isServerUsable(server, linkedStatus: linkedStatus)
                    let status = serverStatus(server)
                    let alias = status == nil ? serverAlias(server) : nil
                    row(server.name, on: on, trailing: status ?? alias, trailingMono: alias != nil, enabled: on || usable) { next in
                        markChanged(.launch)
                        setGroups(switched(group, on: next))
                    }
                }
                if !mcpRows.isEmpty { header("MCP") }
                ForEach(mcpRows, id: \.self) { name in
                    let item = Self.mcp + name
                    let tools = loaded?.mcp.first { $0.name == name }?.tools
                    row(name, on: !off.contains(item), trailing: tools.map { "\($0)" }) {
                        markChanged(.launch)
                        toggleExtension(item, on: $0)
                    }
                }
                if !skillRows.isEmpty { header("Skills") }
                ForEach(skillRows, id: \.self) { name in
                    let item = Self.skill + name
                    row(name, on: !off.contains(item), trailing: nil) {
                        markChanged(.launch)
                        toggleExtension(item, on: $0)
                    }
                }
                if !rules.isEmpty {
                    if hasLaunchSections { PanelRule().padding(.vertical, Space.xs) }
                    header("对话规则")
                    ForEach(rules) { rule in
                        let item = Self.rule + rule.id
                        row(rule.name, on: !off.contains(item), trailing: rule.reason) { on in
                            markChanged(.rules)
                            toggleRule(rule.id, on: on)
                        }
                    }
                    if let onManageRules {
                        ToolsActionRow(title: String(localized: "管理规则…"), symbol: "slider.horizontal.3") {
                            open = false
                            onManageRules()
                        }
                    }
                }
                if toggles != nil, model.loadingExtensions, loaded == nil {
                    HStack { Spinner(size: .mini) }.frame(height: 28).padding(.horizontal, Space.sm)
                }
                if toggles != nil, model.loadFailed {
                    Button { Task { await model.loadExtensions(api: api, agent: agent, profileId: profileId, projectId: projectId, sessionId: sessionId, key: extensionKey, force: true) } } label: {
                        HStack {
                            Text("无法读取技能与工具").foregroundStyle(palette.fg3).lineLimit(1)
                            Spacer(minLength: Space.sm)
                            Text("重试").foregroundStyle(palette.fg2)
                        }
                        .font(RiffetFont.label)
                        .padding(.horizontal, Space.sm)
                        .frame(height: 28)
                    }
                    .buttonStyle(.plain)
                }
                if let error, !error.isEmpty {
                    PanelRule().padding(.vertical, Space.xs)
                    HStack(alignment: .firstTextBaseline, spacing: Space.xs) {
                        Image(icon: "exclamationmark.circle")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.danger)
                            .accessibilityHidden(true)
                        Text(verbatim: error)
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, Space.sm)
                    .padding(.vertical, Space.xs)
                }
                if let footnote = shownPanelNote, offered {
                    PanelRule().padding(.vertical, Space.xs)
                    HStack(alignment: .firstTextBaseline, spacing: Space.xs) {
                        Image(icon: "arrow.clockwise")
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                            .accessibilityHidden(true)
                        Text(verbatim: footnote)
                            .font(RiffetFont.caption)
                            .foregroundStyle(palette.fg3)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, Space.sm)
                    .padding(.vertical, Space.xs)
                }
            }
            .padding(Space.xs)
        }
        .frame(width: 296)
        .frame(maxHeight: 380)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func markChanged(_ kind: ChangeKind) {
        if changedKind == .launch || kind == .launch {
            changedKind = .launch
        } else {
            changedKind = .rules
        }
    }

    private func toggleExtension(_ item: String, on: Bool) {
        setOff(on ? off.filter { $0 != item } : (off.contains(item) ? off : off + [item]))
    }

    private func toggleRule(_ id: String, on: Bool) {
        let item = Self.rule + id
        setOff(on ? off.filter { $0 != item } : (off.contains(item) ? off : off + [item]))
    }

    private func header(_ title: LocalizedStringKey) -> some View {
        // Set over the names, past the rows' check column, so a section reads as one block.
        Text(title)
            .font(RiffetFont.text(RiffetTextSize.xs, weight: .medium))
            .foregroundStyle(palette.fg3)
            .padding(.leading, Space.sm + ToolsRow.checkColumn + Space.sm)
            .padding(.trailing, Space.sm)
            .padding(.top, Space.sm)
            .padding(.bottom, Space.xxs)
    }

    private func row(_ name: String, on: Bool, trailing: String?, trailingMono: Bool = false, enabled: Bool = true, toggle: @escaping (Bool) -> Void) -> some View {
        ToolsRow(name: name, on: on, trailing: trailing, trailingMono: trailingMono, enabled: enabled) { toggle(!on) }
    }
}

private struct ToolsActionRow: View {
    let title: String
    let symbol: String
    let action: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Image(icon: symbol)
                    .font(RiffetFont.caption)
                    .foregroundStyle(palette.fg3)
                    .frame(width: ToolsRow.checkColumn)
                Text(verbatim: title)
                    .font(RiffetFont.label)
                    .foregroundStyle(palette.fg2)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Space.sm)
            .frame(height: 30)
            .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill(hovering ? palette.bgHover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

private struct ToolsRow: View {
    static let checkColumn: CGFloat = 12

    let name: String
    let on: Bool
    let trailing: String?
    var trailingMono = false
    var enabled = true
    let action: () -> Void
    @Environment(\.palette) private var palette
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: Space.sm) {
                Image(icon: "checkmark")
                    .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                    .foregroundStyle(palette.mark)
                    .opacity(on ? 1 : 0)
                    .frame(width: Self.checkColumn)
                Text(verbatim: name).lineLimit(1).truncationMode(.tail).foregroundStyle(palette.fg)
                Spacer(minLength: Space.sm)
                if let trailing {
                    Text(verbatim: trailing)
                        .font(trailingMono ? RiffetFont.mono(RiffetTextSize.x2xs.size) : RiffetFont.caption.monospacedDigit())
                        .foregroundStyle(trailingMono ? palette.fg4 : palette.fg3)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .font(RiffetFont.label)
            .padding(.horizontal, Space.sm)
            .frame(height: 30)
            .background(RoundedRectangle(cornerRadius: Radius.control, style: .continuous).fill(hovering ? palette.bgHover : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.5)
        .onHover { hovering = enabled && $0 }
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// The open conversation's pick, saved with the session; the server restarts an idle CLI to apply it.
/// Optimistically updates and reverts with an explicit error message if the server rejects the save.
struct SessionToolsPicker: View {
    let workbench: Workbench
    let session: Session
    let capabilities: NativeBackendCapabilities
    @State private var model = ToolsPickerModel(remember: false)
    @State private var pendingGroups: [String]?
    @State private var pendingOff: [String]?
    @State private var groupsRequest = 0
    @State private var offRequest = 0
    @State private var saveError: String?

    private static func scope(_ workbench: Workbench, _ session: Session) -> String? {
        if workbench.project(session.projectId)?.isTaskWorkspace == true { return ToolsPickerModel.projectlessScope }
        return session.projectId
    }

    private var matchedRules: [RulePickItem] {
        guard !workbench.isRemoteSession(session), session.archivedAt == nil,
              let rules = workbench.settings?.conversationRules, !rules.isEmpty else { return [] }
        let project = workbench.project(session.projectId)
        let originProject = project?.worktree.flatMap { workbench.project($0.originProjectId) }
        let effectiveModel = workbench.settings?.defaultsFor(agent: session.agentID)?.model
        let matched = ConversationRulesKt.matchConversationRules(
            rules: rules,
            session: session,
            project: project,
            originProject: originProject,
            effectiveModel: effectiveModel
        )
        return matched.map { RulePickItem(id: $0.id, name: $0.name, reason: RulePickItem.matchReason($0)) }
    }

    var body: some View {
        let local = !workbench.isRemoteSession(session)
        ToolsPicker(
            model: model, api: workbench.host.api, capabilities: capabilities,
            agent: session.agentID, profileId: session.backendProfileId, projectId: session.projectId,
            sessionId: session.agentMemberId != nil ? session.id : nil,
            servers: workbench.servers, linkedStatus: workbench.linkedStatus,
            allowAgents: session.origin?.kind != "call" && session.origin?.kind != "room",
            allowLocalTools: local,
            allowServers: local,
            groups: pendingGroups ?? session.toolGroups ?? [],
            off: pendingOff ?? session.extensionsOff ?? [],
            rules: matchedRules,
            note: session.terminalId != nil || session.nativeSessionId != nil ? String(localized: "Agent 空闲时重启后生效") : nil,
            ruleNote: session.terminalId != nil || session.nativeSessionId != nil ? String(localized: "下条消息生效") : nil,
            onManageRules: local && WebHandoff.isAvailable(workbench) ? { WebHandoff.open(.settings(section: "rules"), in: workbench) } : nil,
            error: saveError,
            setGroups: { next in saveGroups(next, local: local) },
            setOff: { next in saveOff(next) }
        )
        .onChange(of: session.id) { _, _ in
            pendingGroups = nil
            pendingOff = nil
            saveError = nil
        }
    }

    private func saveGroups(_ next: [String], local: Bool) {
        let previous = pendingGroups ?? session.toolGroups ?? []
        let servers = { (groups: [String]) in groups.filter { $0.hasPrefix(ToolsPickerModel.serverPrefix) } }
        let serversChanged = local && servers(next) != servers(previous)
        let scope = Self.scope(workbench, session)
        groupsRequest += 1
        let request = groupsRequest
        let targetSessionId = session.id
        saveError = nil
        workbench.reportConfigurationError(nil, for: targetSessionId)
        pendingGroups = next
        Task {
            do {
                _ = try await workbench.updateThrowing(session, toolGroups: next)
                guard request == groupsRequest, session.id == targetSessionId else { return }
                if serversChanged, let scope { ToolsPickerModel.rememberServers(next, scope: scope) }
                pendingGroups = nil
            } catch {
                guard request == groupsRequest, session.id == targetSessionId else { return }
                pendingGroups = nil
                let message = error.riffetMessage.isEmpty ? String(localized: "无法更新技能与工具") : String(localized: "无法更新技能与工具：\(error.riffetMessage)")
                saveError = message
                workbench.reportConfigurationError(message, for: targetSessionId)
            }
        }
    }

    private func saveOff(_ next: [String]) {
        offRequest += 1
        let request = offRequest
        let targetSessionId = session.id
        saveError = nil
        workbench.reportConfigurationError(nil, for: targetSessionId)
        pendingOff = next
        Task {
            do {
                _ = try await workbench.updateThrowing(session, extensionsOff: next)
                guard request == offRequest, session.id == targetSessionId else { return }
                pendingOff = nil
            } catch {
                guard request == offRequest, session.id == targetSessionId else { return }
                pendingOff = nil
                let message = error.riffetMessage.isEmpty ? String(localized: "无法更新技能与工具") : String(localized: "无法更新技能与工具：\(error.riffetMessage)")
                saveError = message
                workbench.reportConfigurationError(message, for: targetSessionId)
            }
        }
    }
}
