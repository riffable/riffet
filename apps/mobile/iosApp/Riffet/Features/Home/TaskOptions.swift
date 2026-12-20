import SwiftUI
import RiffetKit

/// The same server-owned names are used by the composer and its configuration sheets.
enum NativeConfigurationSummary {
    /// What a new task starts with: the draft's picks where the catalog still offers them, else the
    /// shared defaults (`NewSessionDraft`, the same rules as Android).
    @MainActor static func choice(catalog: NativeBackendCatalogEntry, draft: MessageDraft, settings: AppSettings?) -> NewSessionChoice {
        NewSessionDraft(profileId: draft.profileID, model: draft.model, mode: draft.mode, approval: draft.approval)
            .resolve(catalog: catalog, saved: settings?.defaultsFor(agent: catalog.agent), cursorModel: settings?.defaultModel, listed: nil)
    }
    static func model(catalog: NativeBackendCatalogEntry?, selection: String?) -> String {
        let value = selection ?? catalog?.defaultModel
        guard let value, !value.isEmpty else { return String(localized: "选择模型", bundle: .riffet) }
        guard let catalog, !catalog.models.isEmpty else { return value }
        return modelSelectionSummary(catalog: catalog.models, selection: value)
    }
    /// The input's model entry names only the family; parameters remain in its settings sheet.
    static func shortModel(catalog: NativeBackendCatalogEntry?, selection: String?) -> String {
        let label = modelLabel(catalog: catalog?.models ?? [], value: selection ?? catalog?.defaultModel)
        return label.isEmpty ? String(localized: "选择模型", bundle: .riffet) : label
    }
    static func profile(catalog: NativeBackendCatalogEntry?, profileID: String?) -> String? {
        guard let catalog else { return nil }
        if let profileID { return catalog.profiles.first { $0.id == profileID }?.name ?? profileID }
        return catalog.profiles.first { $0.isDefault?.boolValue == true }?.name
    }
    @MainActor static func chooseModel(catalog: NativeBackendCatalogEntry, projectID: String, profileID: String?, value: String, draft: MessageDraft) -> Bool {
        guard draft.projectID == projectID, draft.backendName == nil || AgentID.normalized(draft.backendName) == catalog.agent,
              catalog.available, catalog.capabilities.supportsModelSelection, profileID == nil || catalog.profiles.contains(where: { $0.id == profileID }), catalog.models.contains(where: { $0.value == resolveModelSelection(catalog: catalog.models, selection: value).model }) else { return false }
        draft.profileID = profileID
        draft.model = value
        return true
    }
    /// A new task's model pick: into the draft, and remembered as the agent's default so the next
    /// conversation starts on it (the server records it per provider). A pick the draft no longer
    /// matches is refused with the draft's error.
    @MainActor static func pickNewTaskModel(workbench: Workbench, draft: MessageDraft, agent: String, catalog: NativeBackendCatalogEntry,
                                            projectID: String, profileID: String?, value: String, remember: Bool) {
        guard chooseModel(catalog: catalog, projectID: projectID, profileID: profileID, value: value, draft: draft) else {
            draft.error = String(localized: "项目或 Agent 配置已改变，请重新选择模型。", bundle: .riffet)
            return
        }
        guard remember, let api = workbench.api else { return }
        let old = workbench.settings?.defaultsFor(agent: agent)
        if old?.model == value && old?.profileId == profileID { return }
        let next = NativeBackendDefaults(profileId: profileID, model: value, mode: old?.mode, approval: old?.approval, profileModels: nil)
        Task { if let saved = try? await api.updateSettings(body: AgentSettingsKt.agentDefaultsUpdate(agent: agent, defaults: next)) { workbench.store.applySavedSettings(settings: saved) } }
    }
    @MainActor private static var approvalWriteVersion = 0
    @MainActor private static var approvalWritesPending = 0
    /// A new task's permission pick: updates the draft immediately and writes through to the
    /// agent's saved defaults so future new sessions and Settings stay in sync.
    @MainActor static func pickNewTaskApproval(workbench: Workbench, draft: MessageDraft, agent: String, catalog: NativeBackendCatalogEntry,
                                               approval: String, remember: Bool) {
        guard catalog.capabilities.supportsPermissionSelection,
              catalog.capabilities.permissions.contains(where: { $0.id == approval }) else { return }
        draft.approval = approval
        guard remember, let api = workbench.api else { return }
        let old = workbench.settings?.defaultsFor(agent: agent)
        if old?.approval == approval, approvalWritesPending == 0 {
            if draft.approval == approval { draft.approval = nil }
            return
        }
        approvalWriteVersion += 1
        let version = approvalWriteVersion
        approvalWritesPending += 1
        let next = NativeBackendDefaults(profileId: old?.profileId, model: old?.model, mode: old?.mode, approval: approval, profileModels: nil)
        Task {
            defer { approvalWritesPending -= 1 }
            if let saved = try? await api.updateSettings(body: AgentSettingsKt.agentDefaultsUpdate(agent: agent, defaults: next)) {
                guard version == approvalWriteVersion else { return }
                workbench.store.applySavedSettings(settings: saved)
                if draft.approval == approval { draft.approval = nil }
            }
        }
    }
    static func approval(status: NativeStatus?, agent: String, sessionApproval: String?) -> String? {
        if let sessionApproval, !sessionApproval.isEmpty { return sessionApproval }
        if let value = status?.approval, !value.isEmpty { return value }
        if agent == "cursor", let permission = status?.permission?.lowercased() {
            if permission.range(of: "auto.?review", options: .regularExpression) != nil { return "auto-review" }
            if ["run everything", "unrestricted", "yolo"].contains(where: permission.contains) { return "unrestricted" }
        }
        return nil
    }
    static func permissionTitle(_ id: String, agent: String, label: String?) -> String {
        if agent == "claude" && id == "auto" { return String(localized: "自动模式", bundle: .riffet) }
        return label ?? id
    }
    static func modeTitle(_ id: String, label: String?) -> String {
        if id == "agent" { return String(localized: "执行", bundle: .riffet) }
        return label ?? id
    }
    static func configuration(catalog: NativeBackendCatalogEntry?, profileID: String?, selection: String?) -> String {
        [profile(catalog: catalog, profileID: profileID), model(catalog: catalog, selection: selection)].compactMap { $0 }.joined(separator: " · ")
    }
}

/// Which part of a conversation's options a sheet shows: all of them (会话选项), what the model panel
/// leaves out (更多设置: context, mode, permissions, tools), or 技能与工具 directly from the `+` menu.
enum SessionOptionFocus: String, Identifiable {
    case all, settings, tools
    var id: String { rawValue }
}

/// What the new task's model panel leaves out (更多设置): mode, permissions, and skills and tools; the
/// agent, model and parameters are picked in the panel itself.
struct NewTaskOptions: View {
    let workbench: Workbench
    @Bindable var draft: MessageDraft
    let catalog: NativeBackendCatalogEntry?
    let agent: String
    var loading = false
    var error: String?
    var retry: (() -> Void)?
    /// The tools the new task may use: phones, plugins, linked servers and agent calls.
    var toolDevices: [PublicDevice]?
    var toolPlugins: [PluginDescriptor]? = nil
    var toolServers: [ServerInfo] = []
    var toolLinkedStatus: [String: LinkedServerStatus] = [:]
    var toolAgents = false
    var allowToolServers = false
    var allowTools = true
    var rememberApproval = false
    var toolGroups: [String] = []
    var onPickTools: ([String]) -> Void = { _ in }
    @Environment(\.palette) private var palette
    /// The MCP and Skill switches of the new task; nil where the backend has none.
    var extensions: ExtensionsPick?
    @State private var reader = ExtensionsReader()
    var body: some View { optionsForm }
    /// Whether the MCP and Skill lists have anything to switch; nil while they are unknown or failed to read.
    private func hasSwitches(_ pick: ExtensionsPick) -> Bool? {
        guard let loaded = reader.loaded ?? pick.cached() else { return nil }
        let kit = ExtensionsOff.shared
        let mcp = pick.toggles.mcp ? kit.listed(loaded: loaded.mcp.map(\.name), value: pick.off, prefix: kit.MCP_PREFIX) : []
        let skills = pick.toggles.skills ? kit.listed(loaded: loaded.skills.map(\.name), value: pick.off, prefix: kit.SKILL_PREFIX) : []
        return !(mcp.isEmpty && skills.isEmpty)
    }
    private var optionsForm: some View {
        RiffetForm {
            if draft.projectID == nil {
                Section { Label("请先选择项目，再读取该项目可用的模型。", systemImage: "folder").foregroundStyle(palette.fg2) }
            } else if loading {
                Section { ProgressView() }
            } else if let error {
                RiffetNotice.section(.error, error, actionTitle: String(localized: "重新读取", bundle: .riffet), action: { retry?() })
            } else if let catalog {
                if !catalog.available { RiffetNotice.section(.warning, catalog.reason ?? String(localized: "此 Agent 当前不可用", bundle: .riffet)) }
                let choice = NativeConfigurationSummary.choice(catalog: catalog, draft: draft, settings: workbench.settings)
                if catalog.capabilities.supportsModeSelection {
                    Section("工作模式") {
                        ConfigurationOptionPicker(title: String(localized: "工作模式", bundle: .riffet), options: catalog.capabilities.modes, selection: choice.mode) { draft.mode = $0 }
                    }
                }
                if catalog.capabilities.supportsPermissionSelection {
                    Section {
                        ConfigurationOptionPicker(title: String(localized: "权限模式", bundle: .riffet), options: catalog.capabilities.permissions, selection: choice.approval, permissionAgent: catalog.agent) {
                            NativeConfigurationSummary.pickNewTaskApproval(workbench: workbench, draft: draft, agent: agent, catalog: catalog, approval: $0, remember: rememberApproval)
                        }
                    } header: { Text("权限模式") }
                }
                let riffetSupported = allowTools && catalog.capabilities.supportsRiffetTools && agent != AgentID.chat
                let toolsAvailable = riffetSupported && ToolsPick.offered(
                    devices: toolDevices,
                    value: toolGroups,
                    plugins: toolPlugins,
                    servers: toolServers,
                    linkedStatus: toolLinkedStatus,
                    agents: toolAgents,
                    allowServers: allowToolServers
                )
                // Nothing to toggle, nothing to show; a list not read yet keeps the row.
                let toolsUnknown = riffetSupported && !toolAgents && allowToolServers && toolDevices == nil
                if toolsAvailable || toolsUnknown || extensions.map({ hasSwitches($0) ?? true }) == true {
                    Section {
                        ToolsPickerLink(
                            value: toolGroups,
                            devices: toolsAvailable ? toolDevices : nil,
                            onChange: onPickTools,
                            plugins: toolsAvailable ? toolPlugins : nil,
                            servers: toolsAvailable && allowToolServers ? toolServers : [],
                            linkedStatus: toolLinkedStatus,
                            agents: toolsAvailable && toolAgents,
                            allowServers: toolsAvailable && allowToolServers,
                            extensions: extensions
                        )
                    }
                }
            } else { RiffetNotice.section(.info, String(localized: "尚未读取到此项目的 Agent 配置。", bundle: .riffet), actionTitle: String(localized: "重新读取", bundle: .riffet), action: { retry?() }) }
            RiffetNotice.section(.error, workbench.backendError, actionTitle: String(localized: "重新读取 Agent", bundle: .riffet), action: { Task { await workbench.loadBackends() } })
        }.navigationTitle(String(localized: "更多设置", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
            .task(id: extensions?.key) { if let extensions { await reader.load(extensions, force: false) } }
    }
}

/// Model rows carry their provider identity, so equal model IDs from different providers do not collide.
struct NewTaskModelPicker: View {
    let workbench: Workbench
    let agent: String
    let projectID: String
    let profiles: [NativeBackendProfile]
    let selectedProfileID: String?
    let selection: String?
    let choose: (NativeBackendCatalogEntry, String?, String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var reader = ProfileCatalogs()
    @Environment(\.palette) private var palette
    private var effectiveProfile: String { selectedProfileID ?? profiles.first { $0.isDefault?.boolValue == true }?.id ?? "" }
    private var keys: [String] { profiles.isEmpty ? [""] : profiles.map(\.id) }
    private var usageScope: ModelUsageScope {
        let serverID = workbench.serverOf(projectID)
        return ModelUsageScope(server: ObjectIdentifier(workbench), linkedServer: serverID, backend: agent, project: projectID,
                               profiles: keys, retry: reader.retries, availability: usageAvailability(workbench, serverID: serverID))
    }
    var body: some View {
        RiffetList {
            if reader.loading { Section { ProgressView() } }
            if let selected = reader.catalogs[effectiveProfile] {
                ModelParameterSection(catalog: selected.models, selection: selection ?? selected.defaultModel) { value in choose(selected, effectiveProfile.isEmpty ? nil : effectiveProfile, value) }
            }
            ForEach(keys, id: \.self) { key in
                Section {
                    ModelAccountUsageSummary(account: reader.usage(key)?.account)
                    ModelUsageSupplement(usage: reader.usage(key), workbench: workbench.serverOf(projectID).isEmpty ? workbench : nil) { target in
                        guard target.profileId == key, AgentID.wire(target.backendId) == agent else { return }
                        Task { await reader.refreshUsage(workbench: workbench, scope: usageScope, key: key) }
                    }
                    if let error = reader.failures[key] { RiffetNotice(kind: .error, message: error, actionTitle: String(localized: "重试", bundle: .riffet), action: { reader.retries += 1 }) }
                    if let catalog = reader.catalogs[key] {
                        if !catalog.available { RiffetNotice(kind: .warning, message: catalog.reason ?? String(localized: "不可用", bundle: .riffet)) }
                        let models = catalog.models.filter { query.isEmpty || ($0.name + " " + $0.value).localizedCaseInsensitiveContains(query) }
                        ForEach(models, id: \.value) { model in
                            Button {
                                guard catalog.available else { return }
                                choose(catalog, key.isEmpty ? nil : key, pickedSelection(catalog: catalog.models, model: model.value, currentSelection: selection, remembered: workbench.settings?.defaultsFor(agent: agent)?.profileModels?[key])); dismiss()
                            } label: {
                                ConfigurationChoiceRow(title: cleanLabel(value: model.name), detail: nil, selected: key == effectiveProfile && resolveModelSelection(catalog: catalog.models, selection: selection ?? catalog.defaultModel).model == model.value, trailing: modelUsageLabel(reader.usage(key)?.models[model.value]))
                            }.foregroundStyle(palette.fg).disabled(!catalog.available).accessibilityIdentifier("modelChoice.\(key).\(model.value)")
                        }
                        if models.isEmpty { Text(query.isEmpty ? String(localized: "没有可用的模型", bundle: .riffet) : String(localized: "没有匹配的模型", bundle: .riffet)).foregroundStyle(palette.fg2) }
                    }
                } header: { if let profile = profiles.first(where: { $0.id == key }) { Text(profile.name) } }
            }
        }.accessibilityIdentifier("newTaskModelList")
            .navigationTitle("模型").navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "搜索模型")
            .task(id: usageScope) {
                let scope = usageScope
                await reader.load(workbench: workbench, agent: agent, projectID: projectID, keys: keys, first: effectiveProfile, scope: scope, serverID: scope.linkedServer)
            }
    }
}

struct SessionOptionsView: View {
    let workbench: Workbench
    let session: Session
    var focus: SessionOptionFocus = .all
    @State private var catalog: NativeBackendCatalogEntry?
    @State private var pending = false
    @State private var error: String?
    @State private var loading: Bool

    init(workbench: Workbench, session: Session, focus: SessionOptionFocus = .all, initialCatalog: NativeBackendCatalogEntry? = nil) {
        self.workbench = workbench
        self.session = session
        self.focus = focus
        _catalog = State(initialValue: initialCatalog)
        _loading = State(initialValue: initialCatalog == nil)
    }
    @State private var receipt: Session?
    @State private var restoring = false
    @State private var toolDevices = ToolDevices()
    /// The newest pick shows at once; writes go one at a time and only the newest unsent value follows an in-flight one.
    @State private var pendingTools: [String]?
    @State private var unsentTools: [String]?
    @State private var pendingOff: [String]?
    @State private var unsentOff: [String]?
    @State private var writingTools = false
    @State private var toolsError: String?
    @State private var usageRead: (scope: ModelUsageScope, value: NativeBackendUsage)?
    @Environment(\.palette) private var palette
    private var current: Session {
        let selected = workbench.selected?.id == session.id ? workbench.selected : nil
        let latest = selected ?? workbench.listedSession(session.id) ?? session
        // Bridge a just-saved response only until the shared store reaches its revision.
        // Once it catches up, live state (including archive and delivery changes) wins.
        if let receipt, let revision = receipt.configRevision,
           (latest.configRevision?.int64Value ?? 0) < revision.int64Value { return receipt }
        return latest
    }
    private var effectiveApproval: String? {
        // A just-saved receipt bridges the CLI restart; otherwise its live footer is authoritative.
        if let receipt, let revision = receipt.configRevision,
           (workbench.selected?.configRevision?.int64Value ?? 0) < revision.int64Value { return receipt.approval }
        return NativeConfigurationSummary.approval(status: workbench.selected?.id == session.id ? workbench.status : nil,
            agent: current.agentID, sessionApproval: current.approval)
    }
    private var context: NativeContext? { workbench.selected?.id == session.id ? workbench.context : nil }
    private var usageScope: ModelUsageScope {
        let serverID = workbench.serverOf(current.id)
        return ModelUsageScope(server: ObjectIdentifier(workbench), linkedServer: serverID, backend: current.agentID,
                               project: current.projectId, profiles: [current.backendProfileId ?? ""], session: current.id,
                               availability: usageAvailability(workbench, serverID: serverID))
    }
    private var usage: NativeBackendUsage? { usageRead?.scope == usageScope ? usageRead?.value : nil }
    private var tools: [String] { pendingTools ?? ToolGroups.shared.picks(groups: current.toolGroups) }
    private var extensionsOff: [String] { pendingOff ?? ExtensionsOff.shared.clean(value: current.extensionsOff) }
    private var remoteSession: Bool { !workbench.serverOf(current.id).isEmpty }
    private func callsOffered(_ catalog: NativeBackendCatalogEntry) -> Bool {
        catalog.capabilities.supportsRiffetTools && current.agentID != AgentID.chat && current.archivedAt == nil && current.origin?.kind != "call"
    }
    private func allowServers(_ catalog: NativeBackendCatalogEntry) -> Bool {
        catalog.capabilities.supportsRiffetTools && current.agentID != AgentID.chat && current.archivedAt == nil && !remoteSession
    }
    /// Riffet tools need a backend that takes them and something to pick or switch off; quick chat and archived sessions have none.
    private func phonesShown(_ catalog: NativeBackendCatalogEntry) -> Bool {
        let local = allowServers(catalog)
        return catalog.capabilities.supportsRiffetTools && current.agentID != AgentID.chat && current.archivedAt == nil
            && ToolsPick.offered(
                devices: local ? toolDevices.devices : nil,
                value: tools,
                plugins: local ? toolDevices.plugins : nil,
                servers: local ? workbench.list.servers : [],
                linkedStatus: workbench.list.linkedStatus,
                agents: callsOffered(catalog),
                allowServers: local
            )
    }
    private func extensionsPick(_ catalog: NativeBackendCatalogEntry) -> ExtensionsPick? {
        ExtensionsPick.make(workbench: workbench, allowed: current.agentID != AgentID.chat && current.archivedAt == nil, capabilities: catalog.capabilities,
                            agent: current.agentID, profileId: current.backendProfileId, projectId: current.projectId,
                            off: extensionsOff, onChange: setExtensionsOff)
    }
    private func toolsShown(_ catalog: NativeBackendCatalogEntry) -> Bool { phonesShown(catalog) || extensionsPick(catalog) != nil }
    private var title: String {
        switch focus {
        case .all: String(localized: "会话选项", bundle: .riffet)
        case .settings: String(localized: "更多设置", bundle: .riffet)
        case .tools: String(localized: "技能与工具", bundle: .riffet)
        }
    }
    @ViewBuilder var body: some View {
        if focus == .tools, let catalog {
            let local = allowServers(catalog)
            ToolsPickerPage(
                value: tools,
                devices: local ? toolDevices.devices : nil,
                onChange: setTools,
                plugins: local ? toolDevices.plugins : nil,
                servers: local ? workbench.list.servers : [],
                linkedStatus: workbench.list.linkedStatus,
                agents: callsOffered(catalog),
                allowServers: local,
                extensions: extensionsPick(catalog),
                footnote: current.terminalId != nil || current.nativeSessionId != nil ? String(localized: "Agent 空闲时重启后生效", bundle: .riffet) : nil,
                error: toolsError,
                enabled: !pending && current.archivedAt == nil
            )
            .readsToolDevices(toolDevices, workbench: workbench, enabled: !remoteSession)
            .onChange(of: workbench.selected?.configRevision) { _, _ in if workbench.selected?.id == session.id { receipt = nil } }
        } else {
        RiffetForm {
            if focus == .all { Section("会话") {
                SettingsRowLabel(title: String(localized: "项目", bundle: .riffet), value: workbench.project(current.projectId)?.name ?? current.projectId)
                SettingsRowLabel(title: String(localized: "Agent", bundle: .riffet), value: catalog?.label ?? workbench.agentLabel(current.agentID, serverID: workbench.serverOf(current.id)))
                if let profile = NativeConfigurationSummary.profile(catalog: catalog, profileID: current.backendProfileId) { SettingsRowLabel(title: String(localized: "服务商配置", bundle: .riffet), value: profile) }
                SettingsRowLabel(title: String(localized: "状态", bundle: .riffet), value: current.state.label)
            } }
            SessionContextUsageSection(context: context)
            RiffetNotice.section(.error, error, actionTitle: String(localized: "重新读取", bundle: .riffet), action: { Task { await load() } })
            if loading { Section { ProgressView() } }
            else if let catalog {
                if current.archivedAt != nil { Section {
                    Button {
                        restoring = true
                        // Stays pending until the store shows the session restored; only a failure re-enables it.
                        Task { await workbench.update(current, archived: false); if workbench.error != nil { restoring = false } }
                    } label: {
                        HStack { Label("恢复会话", systemImage: "arrow.uturn.backward"); if restoring { Spacer(); ProgressView() } }
                    }.disabled(restoring || pending)
                }.onDisappear { restoring = false } }
                if focus == .all {
                    if catalog.capabilities.supportsModelSelection {
                        ModelOptions(catalog: catalog.models, selection: current.model ?? catalog.defaultModel, providers: providers(catalog), usage: usage,
                                     usageWorkbench: remoteSession ? nil : workbench, onUsageChanged: { target in
                                         let profile = current.backendProfileId ?? catalog.profiles.first { $0.isDefault?.boolValue == true }?.id
                                         guard target.backendId == current.backendId, target.profileId == profile else { return }
                                         Task { await loadUsage(usageScope) }
                                     },
                                     switchTo: { profile, value in change { api in try await api.nativeSwitchProfile(id: session.id, backendProfileId: profile, model: value) } onDone: { Task { await load() } } }) { value in change { api in try await api.nativeSetModel(id: session.id, model: value) } }
                            .disabled(pending || current.archivedAt != nil)
                    } else { Section { Text("此 Agent 不支持在客户端切换模型。").foregroundStyle(palette.fg2) } }
                }
                if catalog.capabilities.supportsModeSelection {
                    Section("工作模式") {
                        ConfigurationOptionPicker(title: String(localized: "工作模式", bundle: .riffet), options: catalog.capabilities.modes, selection: current.mode) { value in change { api in try await api.nativeSetMode(id: session.id, mode: value) } }
                    }.disabled(pending || current.archivedAt != nil)
                }
                if catalog.capabilities.supportsPermissionSelection {
                    Section {
                        ConfigurationOptionPicker(title: String(localized: "权限模式", bundle: .riffet), options: catalog.capabilities.permissions, selection: effectiveApproval, permissionAgent: catalog.agent) { value in change { api in try await api.nativeSetApproval(id: session.id, approval: value) } }
                    } header: { Text("权限模式") } footer: { Text("只影响此会话；部分 Agent 会重启 CLI。") }
                    .disabled(pending || current.archivedAt != nil)
                }
                if focus == .settings && toolsShown(catalog) {
                    let local = allowServers(catalog)
                    Section {
                        ToolsPickerLink(
                            value: tools,
                            devices: local ? toolDevices.devices : nil,
                            onChange: setTools,
                            plugins: local ? toolDevices.plugins : nil,
                            servers: local ? workbench.list.servers : [],
                            linkedStatus: workbench.list.linkedStatus,
                            agents: callsOffered(catalog),
                            allowServers: local,
                            extensions: extensionsPick(catalog),
                            footnote: current.terminalId != nil || current.nativeSessionId != nil ? String(localized: "Agent 空闲时重启后生效", bundle: .riffet) : nil,
                            error: toolsError
                        )
                    }.disabled(pending || current.archivedAt != nil)
                }
                if current.state.isActive { Section { Text("当前轮次继续执行。模型和工作模式的修改将在 Agent 下次空闲时应用。").riffetFont(.caption).foregroundStyle(palette.fg3) } }
            }
            if pending { Section { ProgressView("正在保存配置…") } }
            if focus == .all { Section {
                Button("重新打开 Agent") { change { api in
                    let result = try await api.startSession(id: session.id)
                    guard let updated = result.session else { throw ClientFailure(String(localized: "Agent 未返回会话，请重新读取后重试", bundle: .riffet)) }
                    workbench.store.retry(); return updated
                } }.disabled(pending || current.archivedAt != nil)
                Button(current.archivedAt == nil ? "归档会话" : "恢复会话") { Task { await workbench.update(current, archived: current.archivedAt == nil) } }.disabled(pending)
            } }
        }
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline).toolbar(.hidden, for: .bottomBar)
        .task { if catalog == nil { await load() } }
        .task(id: usageScope) { await loadUsage(usageScope) }
        .readsToolDevices(toolDevices, workbench: workbench, enabled: !remoteSession)
        .onChange(of: workbench.selected?.configRevision) { _, _ in if workbench.selected?.id == session.id { receipt = nil } }
        }
    }
    @MainActor private func loadUsage(_ scope: ModelUsageScope) async {
        usageRead = nil
        guard focus == .all, workbench.list.linkedStatusOf(serverId: scope.linkedServer) != .offline, let api = workbench.api else { return }
        do {
            let value = try await api.agentUsage(agentId: current.agentID, projectId: nil, profileId: nil, sessionId: current.id, global: false)
            try Task.checkCancellation()
            guard scope == usageScope else { return }
            usageRead = (scope, value)
        } catch is CancellationError { return }
        catch { /* Unknown quota does not prevent choosing a model. */ }
    }
    @MainActor private func load() async {
        guard !pending else { return }
        loading = true; error = nil
        do {
            guard let api = workbench.api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
            let loaded = try await api.sessionCatalog(id: session.id)
            try Task.checkCancellation(); catalog = loaded
        } catch is CancellationError { return }
        catch { self.error = error.riffetMessage; catalog = nil }
        loading = false
    }
    private func rememberServers(_ groups: [String]) {
        let scope = workbench.project(current.projectId)?.system == "task-workspace" ? ToolGroups.shared.PROJECTLESS_SCOPE : current.projectId
        let key = "riffet.ios.\(workbench.baseURL.absoluteString).tool-groups.servers"
        AppStateDefaults.store.set(ToolGroups.shared.encodeServers(raw: AppStateDefaults.store.string(forKey: key), scope: scope, groups: groups), forKey: key)
    }
    private func setTools(_ groups: [String]) { writeLaunchSettings(tools: groups, off: nil) }
    private func setExtensionsOff(_ items: [String]) { writeLaunchSettings(tools: nil, off: items) }
    /// Both lists apply at the next launch and share one writer: the newest pick shows at once, writes go
    /// one at a time, and what is unsent when one answers goes out together in the next request.
    private func writeLaunchSettings(tools: [String]?, off: [String]?) {
        if let tools {
            // Only a change of the machines is remembered: switching a plugin here says nothing about them.
            let servers = { (groups: [String]) in groups.filter { $0.hasPrefix(ToolGroups.shared.SERVER_PREFIX) } }
            if !remoteSession && servers(tools) != servers(self.tools) { rememberServers(tools) }
            unsentTools = tools; pendingTools = tools
        }
        if let off { unsentOff = off; pendingOff = off }
        toolsError = nil
        guard !writingTools else { return }
        writingTools = true
        Task { @MainActor in
            defer { writingTools = false; pendingTools = unsentTools; pendingOff = unsentOff }
            while unsentTools != nil || unsentOff != nil {
                let groups = unsentTools, items = unsentOff
                unsentTools = nil; unsentOff = nil
                do {
                    _ = try await workbench.store.updateSession(id: session.id, body: SessionUpdate(title: nil, tags: nil, archived: nil, pinned: nil, toolGroups: groups, extensionsOff: items))
                } catch { toolsError = error.riffetMessage }
                // The server's answer, or its refusal, is what shows unless a newer pick waits.
                if unsentTools == nil { pendingTools = nil }
                if unsentOff == nil { pendingOff = nil }
            }
        }
    }
    /// The current provider plus the ones the conversation can continue on, in catalog order; empty when nothing qualifies.
    private func providers(_ catalog: NativeBackendCatalogEntry) -> [ModelProvider] {
        guard !catalog.continuations.isEmpty else { return [] }
        let currentID = current.backendProfileId ?? catalog.profiles.first { $0.isDefault?.boolValue == true }?.id ?? ""
        var all = [ModelProvider(id: currentID, name: catalog.profiles.first { $0.id == currentID }?.name ?? currentID, models: catalog.models, isCurrent: true)]
        for item in catalog.continuations where item.profile.id != currentID {
            all.append(ModelProvider(id: item.profile.id, name: catalog.profiles.first { $0.id == item.profile.id }?.name ?? item.profile.name, models: item.models))
        }
        let order = catalog.profiles.map(\.id)
        return all.enumerated().sorted { a, b in
            let l = order.firstIndex(of: a.element.id) ?? Int.max, r = order.firstIndex(of: b.element.id) ?? Int.max
            return l == r ? a.offset < b.offset : l < r
        }.map(\.element)
    }
    private func change(_ action: @escaping (RiffetApi) async throws -> Session, onDone: (() -> Void)? = nil) {
        guard !pending, current.archivedAt == nil else { return }
        pending = true; error = nil
        Task { @MainActor in
            defer { pending = false }
            do {
                guard let api = workbench.api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
                let updated = try await action(api)
                guard updated.id == session.id else { throw ClientFailure(String(localized: "服务器返回了其他会话，配置未确认", bundle: .riffet)) }
                receipt = updated; workbench.store.applySession(session: updated)
                onDone?()
            } catch { self.error = error.riffetMessage }
        }
    }
}

private struct SessionContextUsageSection: View {
    let context: NativeContext?
    @Environment(\.palette) private var palette
    private var reported: NativeContext? {
        guard let context, context.size > 0, context.used >= 0 else { return nil }
        return context
    }
    private func label(_ part: NativeContextBreakdown, in parts: [NativeContextBreakdown]) -> String {
        switch part.id {
        case "system_prompt", "systemPrompt": String(localized: "系统提示词", bundle: .riffet)
        case "tools", "toolDefinitions": String(localized: "工具定义", bundle: .riffet)
        case "rules": String(localized: "规则", bundle: .riffet)
        case "skills": "Skills"
        case "mcp": String(localized: "MCP 与动态工具", bundle: .riffet)
        case "subagents": String(localized: "子 Agent 定义", bundle: .riffet)
        case "summarized_conversation": String(localized: "已压缩的对话", bundle: .riffet)
        case "conversation": String(localized: "对话", bundle: .riffet)
        case "cached_input": String(localized: "缓存输入", bundle: .riffet)
        case "cacheRead": String(localized: "缓存读取", bundle: .riffet)
        case "cache_write", "cacheWrite": String(localized: "缓存写入", bundle: .riffet)
        case "input":
            parts.contains { ["cached_input", "cacheRead", "cacheWrite"].contains($0.id) }
                ? String(localized: "未缓存输入", bundle: .riffet)
                : String(localized: "输入", bundle: .riffet)
        case "output":
            parts.contains { $0.id == "reasoning_output" }
                ? String(localized: "回复输出", bundle: .riffet)
                : String(localized: "输出", bundle: .riffet)
        case "reasoning_output": String(localized: "思考输出", bundle: .riffet)
        case "developerMessages": String(localized: "指令", bundle: .riffet)
        case "userMessages": String(localized: "你的消息", bundle: .riffet)
        case "assistantMessages": String(localized: "回复", bundle: .riffet)
        case "toolResponses": String(localized: "工具结果", bundle: .riffet)
        case "otherMessages": String(localized: "其他", bundle: .riffet)
        default: part.label.isEmpty ? part.id : part.label
        }
    }
    private func shareText(_ tokens: Int64, base: Int64) -> String {
        let share = Double(tokens) / Double(max(1, base))
        return tokens > 0 && share < 0.001 ? "<0.1%" : share.formatted(.percent.precision(.fractionLength(0...1)))
    }
    var body: some View {
        Section("上下文用量") {
            if let context = reported {
                let ratio = Double(context.used) / Double(context.size)
                let tone: Color = ratio >= 0.9 ? palette.danger : ratio >= 0.75 ? palette.warning : palette.primary
                LabeledContent("已使用", value: context.used.formatted() + " tokens")
                    .accessibilityIdentifier("modelContextUsed")
                LabeledContent(context.limitKind == "compaction" ? String(localized: "自动压缩阈值", bundle: .riffet) : String(localized: "上下文窗口", bundle: .riffet), value: context.size.formatted() + " tokens")
                    .accessibilityIdentifier("modelContextSize")
                VStack(alignment: .leading, spacing: 8) {
                    HStack { Text("使用比例"); Spacer(); Text(ratio.formatted(.percent.precision(.fractionLength(0...1)))).monospacedDigit().foregroundStyle(tone) }
                    ProgressView(value: min(1, ratio)).tint(tone).accessibilityHidden(true)
                }.accessibilityElement(children: .combine).accessibilityIdentifier("modelContextUsage")
                let parts = context.breakdown.filter { $0.tokens > 0 }
                let breakdownTotal = parts.reduce(Int64(0)) { $0 + $1.tokens }
                let breakdownBase = context.breakdownEstimated ? max(1, breakdownTotal) : max(1, max(context.size, max(context.used, breakdownTotal)))
                if parts.isEmpty { Text("当前 Agent 尚未提供用量分解。").riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2) }
                else {
                    DisclosureGroup("用量分解") {
                        if context.breakdownEstimated {
                            Text(String(localized: "内容估算 · ~\(breakdownTotal.formatted()) tokens", bundle: .riffet))
                                .riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
                        }
                        ForEach(parts, id: \.id) { part in
                            HStack(alignment: .firstTextBaseline, spacing: 12) {
                                Text(label(part, in: parts)).fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 4)
                                VStack(alignment: .trailing, spacing: 3) {
                                    Text("\(context.breakdownEstimated ? "~" : "")\(part.tokens.formatted()) tokens").monospacedDigit()
                                    Text(shareText(part.tokens, base: breakdownBase))
                                        .riffetFont(.caption).foregroundStyle(palette.fg3).monospacedDigit()
                                }
                            }.riffetFont(.label, weight: .regular).padding(.vertical, 3).accessibilityElement(children: .combine)
                                .accessibilityIdentifier("modelContextPart.\(part.id)")
                        }
                    }
                }
            } else {
                Text("当前 Agent 尚未报告上下文用量。").foregroundStyle(palette.fg2)
                    .accessibilityIdentifier("modelContextUnavailable")
            }
        }
    }
}

struct ConfigurationChoiceRow: View {
    let title: String
    var markBackend: String? = nil
    let detail: String?
    let selected: Bool
    /// A short figure before the check, such as how many tools an MCP server has.
    var trailing: String? = nil
    /// One line in a list's standard row height (the model panel); otherwise room for a second line.
    var compact = false
    @Environment(\.padLayout) private var padLayout
    @Environment(\.palette) private var palette
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if let markBackend { AgentGlyph(agent: markBackend, size: 15) }
                    Text(title).fixedSize(horizontal: false, vertical: true)
                }
                if let detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).fixedSize(horizontal: false, vertical: true) }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if let trailing { Text(trailing).riffetFont(.label, weight: .regular).foregroundStyle(palette.fg3).monospacedDigit() }
            if !padLayout.isTablet && selected { Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent).accessibilityLabel("已选择") }
            else if !padLayout.isTablet && trailing != nil { Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).hidden() }
        }
        .padding(.vertical, compact ? 0 : 4)
        .padding(.horizontal, compact ? RiffetMetrics.floatingGap : 0)
        .frame(minHeight: compact ? RiffetMetrics.hitTarget : 36)
        .background(padLayout.isTablet && selected ? palette.bgActive : .clear, in: RoundedRectangle(cornerRadius: RiffetMetrics.rowRadius))
        .contentShape(Rectangle())
    }
}

private struct ConfigurationOptionPicker: View {
    let title: String
    let options: [NativeBackendOption]
    let selection: String?
    var permissionAgent: String?
    let choose: (String) -> Void
    @Environment(\.palette) private var palette
    var body: some View {
        ForEach(options, id: \.id) { option in
            if let permissionAgent {
                let risky = PermissionTier.of(option.id) == .full
                Button { choose(option.id) } label: {
                    HStack(spacing: 12) {
                        PermissionIconView(mode: option.id, size: 18, color: risky ? palette.warning : palette.fg2)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(NativeConfigurationSummary.permissionTitle(option.id, agent: permissionAgent, label: option.label))
                                .riffetFont(.body).foregroundStyle(risky ? palette.warning : palette.fg)
                            if let subtitle = option.description_, !subtitle.isEmpty {
                                Text(subtitle).riffetFont(.caption).foregroundStyle(palette.fg3)
                            }
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "checkmark").riffetFont(.label, weight: .semibold).foregroundStyle(palette.accent)
                            .opacity(selection == option.id ? 1 : 0)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selection == option.id ? .isSelected : [])
                .accessibilityIdentifier("configurationOption.\(option.id)")
            } else {
                SettingsCheckRow(title: NativeConfigurationSummary.modeTitle(option.id, label: option.label),
                                 subtitle: option.description_, selected: selection == option.id) { choose(option.id) }
                    .accessibilityIdentifier("configurationOption.\(option.id)")
            }
        }
        if options.isEmpty { Text("没有可用选项").foregroundStyle(palette.fg2) }
    }
}

/// One provider's models in a conversation that can continue on other providers.
private struct ModelProvider: Identifiable {
    let id: String
    let name: String
    let models: [ModelInfo]
    var isCurrent = false
}

/// A suspended quota answer belongs to exactly one server, agent and provider selection.
struct ModelUsageScope: Hashable {
    let server: ObjectIdentifier
    var linkedServer: String = ""
    let backend: String
    let project: String
    let profiles: [String]
    var session: String? = nil
    var retry = 0
    var availability = ""
}

struct ModelAccountUsageSummary: View {
    let account: AccountUsage?
    @Environment(\.palette) private var palette
    var body: some View {
        if let account, hasAccountQuota(account: account) {
            if !account.windows.isEmpty {
                let now = platformNowMillis()
                let hasZeroWindow = account.windows.contains { remainingPercent(used: $0.usedPercent) <= 0 }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(String(localized: "剩余额度", bundle: .riffet)).riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg2)
                        Text(String(localized: "全部模型", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
                        Spacer(minLength: 4)
                        if account.limitReached && !hasZeroWindow {
                            Text(String(localized: "已达限额", bundle: .riffet)).riffetFont(.caption, weight: .medium).foregroundStyle(palette.danger)
                        }
                    }
                    ForEach(Array(account.windows.enumerated()), id: \.offset) { _, window in
                        let left = remainingPercent(used: window.usedPercent)
                        let reset = resetLabel(iso: window.resetsAt, now: now, offsetOf: {
                            KotlinLong(longLong: platformUtcOffsetMillis(epochMillis: $0.int64Value))
                        })
                        let tone = left <= 0 ? palette.danger : left < 20 ? palette.warning : palette.fg2
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(verbatim: windowName(minutes: window.windowMinutes)).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
                            Spacer(minLength: 8)
                            if let reset { Text(verbatim: reset).riffetFont(.caption).foregroundStyle(palette.fg4).lineLimit(1) }
                            Text(verbatim: "\(left)%").riffetFont(.caption, weight: .medium).monospacedDigit().foregroundStyle(tone)
                                .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                                .frame(minWidth: 36, alignment: .trailing)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            } else {
                let credits = localizedUsageCredits(account)
                HStack(spacing: 8) {
                    Text(String(localized: "剩余额度", bundle: .riffet)).riffetFont(.caption, weight: .medium).foregroundStyle(palette.fg2)
                    Spacer(minLength: 8)
                    if account.limitReached {
                        Text(String(localized: "已达限额", bundle: .riffet)).riffetFont(.caption, weight: .medium).foregroundStyle(palette.danger)
                    } else if let credits {
                        Text(verbatim: credits).riffetFont(.caption, weight: .medium).monospacedDigit().foregroundStyle(palette.fg2)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private func localizedUsageCredits(_ account: AccountUsage) -> String? {
    guard let credits = account.credits else { return nil }
    if credits.unlimited { return String(localized: "不限点数", bundle: .riffet) }
    guard let balance = credits.balance?.doubleValue else { return nil }
    let value = formatQuotaAmount(value: balance.rounded(.towardZero))
    return String(localized: "\(value) 点", bundle: .riffet)
}

struct ModelUsageSupplement: View {
    let usage: NativeBackendUsage?
    let workbench: Workbench?
    var onUsageChanged: (AccountUsageInvalidation) -> Void = { _ in }
    @Environment(\.palette) private var palette

    var body: some View {
        let details = usage?.summary?.details
        let plugin = workbench?.plugins.directory.plugins.first { $0.id == details?.pluginId && $0.enabled }
        let active = details == nil || workbench?.plugins.directory.loaded != true || plugin != nil
        let items = active ? usageSupplement(usage: usage, creditsValue: creditsValue) : []
        Group {
            if let workbench, workbench.api != nil, !workbench.list.unreachable, let details, let plugin {
                NavigationLink {
                    PluginPageScreen(workbench: workbench, plugin: plugin, root: details.path,
                                     depth: details.path == nil ? 0 : 1, onUsageChanged: onUsageChanged)
                } label: { row(items) }
                .navigationLinkIndicatorVisibility(.hidden)
                .buttonStyle(RiffetRowPressStyle.rounded)
                .accessibilityHint(String(localized: "查看详情", bundle: .riffet))
            } else if !items.isEmpty {
                row(items)
            }
        }
        .listRowInsets(EdgeInsets(top: 0, leading: RiffetMetrics.groupInset - RiffetMetrics.floatingGap,
                                  bottom: 0, trailing: RiffetMetrics.groupInset - RiffetMetrics.floatingGap))
    }

    private func row(_ items: [UsageSupplementItem]) -> some View {
        HStack(spacing: RiffetMetrics.floatingGap) {
            if items.isEmpty { Text(String(localized: "查看详情", bundle: .riffet)) }
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: RiffetMetrics.floatingGap) {
                    Text(verbatim: item.label)
                    Spacer(minLength: 0)
                    Text(verbatim: item.value).riffetFont(.caption, weight: .medium).monospacedDigit().foregroundStyle(palette.fg2)
                }
            }
        }
        .riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1)
        .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: .leading)
        .padding(.horizontal, RiffetMetrics.floatingGap)
        .accessibilityElement(children: .combine)
    }

    private func creditsValue(_ credits: UsageCredits) -> String? {
        if credits.unlimited { return String(localized: "不限", bundle: .riffet) }
        guard let balance = credits.balance?.doubleValue, balance.isFinite else { return nil }
        let format = FloatingPointFormatStyle<Double>.number.locale(AppLocalization.shared.locale).precision(.fractionLength(0...2))
        return balance > 0 && balance < 0.01 ? "<\((0.01).formatted(format))" : balance.formatted(format)
    }
}

/// Exact model IDs and the server's reported quota and load values.
func modelUsageLabel(_ status: ModelStatus?) -> String? {
    guard let status else { return nil }
    var parts: [String] = []
    if let quota = status.quota {
        if quota.depleted {
            parts.append(String(localized: "额度已用完", bundle: .riffet))
        } else if let left = quota.remaining?.intValue, let limit = quota.limit?.intValue {
            let amount = String(left), total = String(limit)
            parts.append(String(localized: "剩余 \(amount) / \(total)", bundle: .riffet))
        } else {
            let value = (Double(remainingPercent(used: quota.usedPercent)) / 100)
                .formatted(.percent.locale(AppLocalization.shared.locale))
            parts.append(String(localized: "剩余 \(value)", bundle: .riffet))
        }
    }
    if let daily = status.dailyQuota {
        let left = formatQuotaAmount(value: daily.remaining), limit = formatQuotaAmount(value: daily.limit)
        parts.append(String(localized: "每日剩余 \(left) / \(limit)", bundle: .riffet))
        if daily.depleted { parts.append(String(localized: "低优先级", bundle: .riffet)) }
    }
    if quotaUnavailable(status: status) { parts.append(String(localized: "额度不可用", bundle: .riffet)) }
    if let load = status.loadPercent {
        let value = (Double(load.intValue) / 100).formatted(.percent.locale(AppLocalization.shared.locale))
        parts.append(String(localized: "负载 \(value)", bundle: .riffet))
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

private struct ModelOptions: View {
    let catalog: [ModelInfo]
    let selection: String?
    /// Non-empty groups the models by provider; `catalog` belongs to the one marked current.
    var providers: [ModelProvider] = []
    var usage: NativeBackendUsage?
    var usageWorkbench: Workbench?
    var onUsageChanged: (AccountUsageInvalidation) -> Void
    var switchTo: (String, String) -> Void = { _, _ in }
    let choose: (String) -> Void
    @Environment(\.palette) private var palette
    var body: some View {
        Section("模型") {
            if providers.isEmpty {
                ModelAccountUsageSummary(account: usage?.account)
                ModelUsageSupplement(usage: usage, workbench: usageWorkbench, onUsageChanged: onUsageChanged)
            }
            NavigationLink {
                ModelSelectionList(catalog: catalog, selection: selection, providers: providers, usage: usage, usageWorkbench: usageWorkbench, onUsageChanged: onUsageChanged, switchTo: switchTo, choose: choose)
            } label: { Text(selection?.isEmpty == false ? modelSelectionSummary(catalog: catalog, selection: selection) : String(localized: "选择模型", bundle: .riffet)).fixedSize(horizontal: false, vertical: true) }
            .disabled(catalog.isEmpty)
            if catalog.isEmpty { Text(String(localized: "没有可用的模型", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3) }
            if let selection, !selection.isEmpty, !catalog.contains(where: { $0.value == resolveModelSelection(catalog: catalog, selection: selection).model }) {
                Text(String(localized: "不在模型列表中：\(selection)", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3)
            }
        }
        ModelParameterSection(catalog: catalog, selection: selection, choose: choose)
    }
}

private struct ModelSelectionList: View {
    let catalog: [ModelInfo]
    let selection: String?
    var providers: [ModelProvider] = []
    var usage: NativeBackendUsage?
    var usageWorkbench: Workbench?
    var onUsageChanged: (AccountUsageInvalidation) -> Void
    var switchTo: (String, String) -> Void = { _, _ in }
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var query = ""
    private var groups: [ModelProvider] { providers.isEmpty ? [ModelProvider(id: "", name: "", models: catalog, isCurrent: true)] : providers }
    var body: some View {
        RiffetList {
            ForEach(groups) { provider in
                Section {
                    if provider.isCurrent {
                        ModelAccountUsageSummary(account: usage?.account)
                        ModelUsageSupplement(usage: usage, workbench: usageWorkbench, onUsageChanged: onUsageChanged)
                    }
                    ProviderModelRows(provider: provider, query: query, selection: selection, usage: provider.isCurrent ? usage : nil, switchTo: switchTo, choose: choose)
                }
                header: { if !providers.isEmpty { Text(provider.name) } }
            }
            if groups.allSatisfy({ $0.models.allSatisfy { !(query.isEmpty || ($0.name + " " + $0.value).localizedCaseInsensitiveContains(query)) } }) { Text("没有匹配的模型").foregroundStyle(palette.fg2) }
        }.navigationTitle("模型").navigationBarTitleDisplayMode(.inline).searchable(text: $query, prompt: "搜索模型")
    }
}

/// Model rows of one provider; picking another provider's model switches the conversation to it.
private struct ProviderModelRows: View {
    let provider: ModelProvider
    let query: String
    let selection: String?
    let usage: NativeBackendUsage?
    let switchTo: (String, String) -> Void
    let choose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    var body: some View {
        ForEach(provider.models.filter { query.isEmpty || ($0.name + " " + $0.value).localizedCaseInsensitiveContains(query) }, id: \.value) { model in
            Button {
                let value = pickedSelection(catalog: provider.models, model: model.value, currentSelection: selection, remembered: nil)
                if provider.isCurrent { choose(value) } else { switchTo(provider.id, value) }
                dismiss()
            } label: {
                ConfigurationChoiceRow(title: cleanLabel(value: model.name), detail: nil, selected: provider.isCurrent && resolveModelSelection(catalog: provider.models, selection: selection).model == model.value, trailing: modelUsageLabel(usage?.models[model.value]))
            }.foregroundStyle(palette.fg).accessibilityIdentifier("sessionModelChoice.\(provider.id).\(model.value)")
        }
    }
}

struct ModelParameterSection: View {
    let catalog: [ModelInfo]
    let selection: String?
    var settingsControls = false
    let choose: (String) -> Void
    @State private var contextFallback: [String: String] = [:]
    @Environment(\.palette) private var palette
    private var resolved: ParsedSelection { resolveModelSelection(catalog: catalog, selection: selection) }
    private var params: [ModelParam_] { catalogParams(catalog: catalog, model: resolved.model, overrides: resolved.params) }
    var body: some View {
        if !params.isEmpty { Section("模型参数") {
            ForEach(params, id: \.id) { param in
                let kind = paramKind(param: param)
                if kind == .toggle || kind == .fast || kind == .max {
                    Toggle(isOn: Binding(get: { isOn(param: param) }, set: { on in
                        if kind == .max && on && !isOn(param: param) { contextFallback[resolved.model] = param.value }
                        apply(param, toggledValue(param: param, on: on, fallback: contextFallback[resolved.model]))
                    })) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: parameterTitle(param))
                            let hint = kind == .fast
                                ? String(localized: "响应更快，用量更高", bundle: .riffet)
                                : paramHint(param: param)
                            if !hint.isEmpty { Text(verbatim: hint).riffetFont(.caption).foregroundStyle(palette.fg3) }
                        }
                    }.tint(palette.primary)
                    .accessibilityIdentifier("modelParameter.\(param.id)")
                    if kind == .max && !isOn(param: param) && contextChoices(param: param).count > 1 {
                        if settingsControls {
                            settingsChoice(param, title: String(localized: "上下文", bundle: .riffet), choices: contextChoices(param: param).map { .init(id: $0.value, title: localizedModelOption(param, $0.value)) })
                        } else {
                        Picker(String(localized: "上下文", bundle: .riffet), selection: Binding(get: { param.value }, set: { apply(param, $0) })) { ForEach(contextChoices(param: param), id: \.value) { option in Text(verbatim: localizedModelOption(param, option.value)).tag(option.value) } }.pickerStyle(.menu)
                        }
                    }
                } else if settingsControls {
                    settingsChoice(param, title: parameterTitle(param), choices: listValues(param: param).map { .init(id: $0.value, title: localizedModelOption(param, $0.value)) })
                } else {
                    Picker(parameterTitle(param) as String, selection: Binding(get: { param.value }, set: { apply(param, $0) })) {
                        ForEach(listValues(param: param), id: \.value) { option in Text(verbatim: localizedModelOption(param, option.value)).tag(option.value) }
                    }.pickerStyle(.menu).accessibilityIdentifier("modelParameter.\(param.id)")
                }
            }
        } }
    }
    @ViewBuilder private func settingsChoice(_ param: ModelParam_, title: String, choices: [RiffetPickerOption<String>]) -> some View {
        let binding = Binding(get: { param.value }, set: { apply(param, $0) })
        if (2...3).contains(choices.count) && choices.allSatisfy({ $0.title.count <= 8 && !$0.title.contains(" ") }) {
            LabeledContent {
                Picker(title, selection: binding) { ForEach(choices) { option in Text(verbatim: option.title).tag(option.id) } }.pickerStyle(.segmented).labelsHidden()
            } label: { Text(verbatim: title).riffetFont(.body).foregroundStyle(palette.fg) }
            .accessibilityIdentifier("modelParameter.\(param.id)")
        } else {
            RiffetPickerRow(title: title, options: choices, selection: binding).accessibilityIdentifier("modelParameter.\(param.id)")
        }
    }
    private func apply(_ param: ModelParam_, _ value: String) { choose(selectionWithParam(catalog: catalog, currentSelection: selection ?? resolved.model, paramId: param.id, value: value)) }
    private func parameterTitle(_ param: ModelParam_) -> String { modelParameterTitle(param) }
}

/// The parameter's name as every phone shows it: the CLI's own words for the common ones.
private func localizedModelOption(_ param: ModelParam_, _ value: String) -> String {
    if value == "default", paramKind(param: param) == .effort || param.id == "context" {
        return String(localized: "默认", bundle: .riffet)
    }
    return optionLabel(param: param, value: value)
}

func modelParameterTitle(_ param: ModelParam_) -> String {
    if param.id == "context" { return String(localized: "上下文", bundle: .riffet) }
    return switch paramKind(param: param) {
    case .max: String(localized: "最大", bundle: .riffet)
    case .toggle where param.id == "thinking": String(localized: "思考", bundle: .riffet)
    default: paramTitle(param: param)
    }
}

/// The model's parameters as one row of chips in the model panel: a switch is a toggle chip, a choice a
/// menu chip showing its value (Effort by its value alone, which already reads as an effort).
struct ModelParameterChips: View {
    let catalog: [ModelInfo]
    let selection: String?
    let choose: (String) -> Void
    @State private var contextFallback: [String: String] = [:]
    private var resolved: ParsedSelection { resolveModelSelection(catalog: catalog, selection: selection) }
    private var params: [ModelParam_] { catalogParams(catalog: catalog, model: resolved.model, overrides: resolved.params) }
    var body: some View {
        if !params.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(params, id: \.id) { param in chips(param) }
                }.padding(.horizontal, RiffetMetrics.pageInset)
            }.scrollClipDisabled()
        }
    }
    @ViewBuilder private func chips(_ param: ModelParam_) -> some View {
        let kind = paramKind(param: param)
        if kind == .toggle || kind == .fast || kind == .max {
            RiffetToggleChip(title: modelParameterTitle(param), isOn: Binding(get: { isOn(param: param) }, set: { on in
                if kind == .max && on && !isOn(param: param) { contextFallback[resolved.model] = param.value }
                apply(param, toggledValue(param: param, on: on, fallback: contextFallback[resolved.model]))
            })).accessibilityIdentifier("modelParameter.\(param.id)")
            let choices = contextChoices(param: param)
            if kind == .max && !isOn(param: param) && choices.count > 1 {
                RiffetMenuChip(title: choices.first { $0.value == param.value }?.label ?? param.value, leading: { EmptyView() }) {
                    Picker(String(localized: "上下文", bundle: .riffet), selection: Binding(get: { param.value }, set: { apply(param, $0) })) {
                        ForEach(choices, id: \.value) { option in Text(verbatim: localizedModelOption(param, option.value)).tag(option.value) }
                    }.pickerStyle(.inline)
                }.accessibilityLabel(String(localized: "上下文", bundle: .riffet))
            }
        } else {
            let value = localizedModelOption(param, param.value)
            RiffetMenuChip(title: kind == .effort ? value : "\(modelParameterTitle(param)) \(value)", leading: { EmptyView() }) {
                Picker(modelParameterTitle(param) as String, selection: Binding(get: { param.value }, set: { apply(param, $0) })) {
                    ForEach(listValues(param: param), id: \.value) { option in Text(verbatim: localizedModelOption(param, option.value)).tag(option.value) }
                }.pickerStyle(.inline)
            }
            .accessibilityLabel(modelParameterTitle(param)).accessibilityValue(value)
            .accessibilityIdentifier("modelParameter.\(param.id)")
        }
    }
    private func apply(_ param: ModelParam_, _ value: String) { choose(selectionWithParam(catalog: catalog, currentSelection: selection ?? resolved.model, paramId: param.id, value: value)) }
}
