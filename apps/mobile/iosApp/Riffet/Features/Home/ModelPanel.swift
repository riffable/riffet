import SwiftUI
import RiffetKit

// The composer's model chip opens a picker panel (ios.md §4.3): a sheet from the bottom whose top bar
// holds the agents (on a new task) and the providers, whose list holds one provider's models, and whose
// bottom bar holds the model's parameters and the way on to 更多设置 (mode, permissions, skills and
// tools), pushed inside the panel. Picking a model closes it; parameters change in place.

/// One provider's models in the panel; `id` is the profile ("" where the agent has none).
struct ModelPanelGroup: Identifiable {
    let id: String
    /// The provider's name, shown as its chip when there are several.
    var title: String?
    let models: [ModelInfo]
    let isCurrent: Bool
    var usage: NativeBackendUsage?
    var unavailable: String?
    var failure: String?
}

/// The panel's content; the two owners below read the data and apply the picks.
private struct ModelPanel: View {
    var agents: [RiffetChipBar<String>.Item]? = nil
    var agent: Binding<String>? = nil
    let groups: [ModelPanelGroup]
    let selection: String?
    var loading = false
    var error: String?
    var retry: (() -> Void)?
    var note: String?
    var caption: String?
    var enabled = true
    var usageWorkbench: Workbench?
    var onUsageChanged: (ModelPanelGroup, AccountUsageInvalidation) -> Void = { _, _ in }
    let pick: (ModelPanelGroup, ModelInfo) -> Void
    var parameters: [ModelInfo]?
    var choose: (String) -> Void = { _ in }
    let more: () -> AnyView
    /// The provider whose models the list shows; nil follows the current one.
    @State private var browsing: String?
    /// The list already brought the current model into view for this agent and provider.
    @State private var landed: String?
    @State private var scrolled = false
    @Environment(\.palette) private var palette
    @Environment(\.displayScale) private var scale

    private var shownID: String? {
        if let browsing, groups.contains(where: { $0.id == browsing }) { return browsing }
        return groups.first(where: \.isCurrent)?.id ?? groups.first?.id
    }
    private var shown: ModelPanelGroup? { groups.first { $0.id == shownID } }
    private var modelRowInsets: EdgeInsets {
        EdgeInsets(top: 0, leading: RiffetMetrics.floatingGap, bottom: 0, trailing: RiffetMetrics.floatingGap)
    }
    /// The models are still on their way: placeholder rows hold the list's place.
    private var placeholder: Bool { error == nil && note == nil && (shown.map { loading && $0.models.isEmpty && $0.failure == nil } ?? true) }
    private var currentModel: String? {
        guard let group = groups.first(where: \.isCurrent) else { return nil }
        return resolveModelSelection(catalog: group.models, selection: selection).model
    }
    /// Where the current model would be shown: the shown provider, and whether it lists the model yet.
    private var landingKey: String {
        let listed = shown.map { group in group.isCurrent && !placeholder && group.models.contains { $0.value == currentModel } } ?? false
        return "\(agent?.wrappedValue ?? "")|\(shownID ?? "")|\(listed)"
    }
    /// Brings the current model to the middle of the list, once per agent and provider unless `again`,
    /// and never after the person has scrolled.
    private func land(_ proxy: ScrollViewProxy, again: Bool = false) {
        guard again || landed != landingKey, !scrolled, landingKey.hasSuffix("|true"), let currentModel else { return }
        landed = landingKey
        proxy.scrollTo(currentModel, anchor: .center)
    }

    var body: some View {
        // The bars sit above and below the list, not over it: the list scrolls in the space between
        // them, so nothing passes under the chips on the sheet's glass.
        VStack(spacing: 0) {
            topBar
            // Only the list in the reader: the chip bars scroll themselves.
            ScrollViewReader { proxy in
                RiffetList(rowHeight: RiffetMetrics.hitTarget, inSheet: true) { content }
                    .transaction { $0.animation = nil }
                    // The current model is in view once the panel has grown into place, and when the models arrive later.
                    .onSettledSize { land(proxy, again: true) }
                    .onChange(of: landingKey) { _, _ in land(proxy) }
                    .onScrollPhaseChange { _, phase in if phase == .interacting { scrolled = true } }
            }
            bottomBar.transaction { $0.animation = nil }
        }
        // A title like the page it pushes, so the bar stays put when 更多设置 opens.
        .navigationTitle(agentRow == nil ? String(localized: "模型", bundle: .riffet) : String(localized: "Agent 与模型", bundle: .riffet))
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: agent?.wrappedValue) { _, _ in browsing = nil; landed = nil; scrolled = false }
        // No layout animation: switching agent changes the list several times in a row (placeholder,
        // models, quota), and springing each change shook the panel. The placeholder rows keep the
        // layout still instead.
    }

    @ViewBuilder private var content: some View {
        if let error {
            RiffetNotice.section(.error, error, actionTitle: retry == nil ? nil : String(localized: "重新读取", bundle: .riffet), action: retry)
        } else if let note {
            Section { Text(verbatim: note).foregroundStyle(palette.fg2) }
        } else if let group = shown, !placeholder {
            Section {
                if let account = group.usage?.account { ModelAccountUsageSummary(account: account) }
                ModelUsageSupplement(usage: group.usage, workbench: usageWorkbench) { onUsageChanged(group, $0) }
                if let failure = group.failure {
                    RiffetNotice(kind: .error, message: failure, actionTitle: retry == nil ? nil : String(localized: "重试", bundle: .riffet), action: retry)
                } else if let unavailable = group.unavailable {
                    RiffetNotice(kind: .warning, message: unavailable)
                }
                let current = group.isCurrent ? currentModel : nil
                let statuses = group.usage?.models
                ForEach(group.models, id: \.value) { model in
                    Button { pick(group, model) } label: {
                        ConfigurationChoiceRow(title: cleanLabel(value: model.name), detail: nil, selected: model.value == current,
                                               trailing: modelUsageLabel(statuses?[model.value], costMultiplier: model.costMultiplier), compact: true)
                    }
                    .foregroundStyle(palette.fg).disabled(!enabled || group.unavailable != nil)
                    .buttonStyle(RiffetRowPressStyle.rounded)
                    .accessibilityAddTraits(model.value == current ? .isSelected : [])
                    .listRowInsets(modelRowInsets)
                    .id(model.value).accessibilityIdentifier("modelChoice.\(group.id).\(model.value)")
                }
                if group.models.isEmpty && group.failure == nil { Text("没有可用的模型").foregroundStyle(palette.fg2) }
            } footer: { if let caption { Text(verbatim: caption) } }
        } else {
            Section {
                ForEach(0..<RiffetPanelMetrics.placeholderRows, id: \.self) { _ in
                    ConfigurationChoiceRow(title: "model-name-placeholder", detail: nil, selected: false, compact: true)
                        .listRowInsets(modelRowInsets)
                }
            }
            .redacted(reason: .placeholder).accessibilityHidden(true)
        }
    }

    /// The agents, then the providers: what the list below belongs to.
    /// The agents to choose between: a new task with more than one.
    private var agentRow: [RiffetChipBar<String>.Item]? { agents.flatMap { $0.count > 1 ? $0 : nil } }

    @ViewBuilder private var topBar: some View {
        let providers = groups.count > 1 && note == nil && error == nil
        if agentRow != nil || providers {
            RiffetPanelBar(edge: .top) {
                if let agentRow, let agent { RiffetChipBar(items: agentRow, selection: agent) }
                if providers {
                    RiffetChipBar(items: groups.map { .init(value: $0.id, title: $0.title ?? $0.id) },
                                  selection: Binding(get: { shownID ?? "" }, set: { browsing = $0 }))
                        .accessibilityLabel(String(localized: "服务商配置", bundle: .riffet))
                }
            }
        } else {
            Color.clear.frame(height: RiffetPanelMetrics.gap)
        }
    }

    /// The model's parameters, scrolling in the width they get, then the way on to the settings the panel
    /// leaves out: a fixed button after a hairline, so the chips never crowd it.
    private var bottomBar: some View {
        RiffetPanelBar(edge: .bottom) {
            HStack(spacing: 0) {
                if let parameters, !parameters.isEmpty, note == nil {
                    ModelParameterChips(catalog: parameters, selection: selection, choose: choose).disabled(!enabled)
                }
                Spacer(minLength: 0)
                Rectangle().fill(palette.line).frame(width: 1 / scale, height: RiffetMetrics.chipHeight)
                NavigationLink { more() } label: {
                    Image(systemName: "slider.horizontal.3").riffetFont(.body).foregroundStyle(palette.fg2)
                        .frame(width: RiffetMetrics.hitTarget + RiffetMetrics.floatingGap, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
                .accessibilityLabel(String(localized: "更多设置", bundle: .riffet))
                .accessibilityIdentifier("modelPanelMore")
                .padding(.trailing, RiffetMetrics.floatingGap)
            }
        }
    }
}

// MARK: - Model usage

/// The server's reported quota, load and cost multiplier for one model.
func modelUsageLabel(_ status: ModelStatus?, costMultiplier: KotlinDouble? = nil) -> String? {
    let multiplier = formatCostMultiplier(value: status?.costMultiplier ?? costMultiplier)
    guard let status else { return multiplier }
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
    if let multiplier { parts.append(multiplier) }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

// MARK: - New task

/// The new task's model chip: agent, provider, model and parameters, saved into the draft and remembered
/// as the agent's default like the options sheet does.
struct NewTaskModelPanel: View {
    let workbench: Workbench
    @Bindable var draft: MessageDraft
    let catalog: NativeBackendCatalogEntry?
    /// The Agent's wire id.
    let agent: String
    var loading = false
    var error: String?
    var retry: (() -> Void)?
    var assistant = false
    var serverID: String = ""
    var sourceLabel: String? = nil
    let more: () -> AnyView
    let close: () -> Void
    @State private var reader = ProfileCatalogs()

    private var activeBackends: [NativeBackendCatalogEntry] { workbench.backends(for: serverID) }
    private var activeSettings: AppSettings? { workbench.settings(for: serverID) }
    private var agents: [NativeBackendCatalogEntry] {
        activeBackends.filter { entry in
            guard entry.available || entry.agent == agent else { return false }
            return assistant ? AssistantKt.isStandingMemberAgent(entry: entry) : entry.agent != AgentID.chat
        }
    }
    /// The agent as the app's agent list has it: its providers are known the moment it is picked, before
    /// its own catalog arrives, so the provider row does not appear a moment later.
    private var agentEntry: NativeBackendCatalogEntry? { activeBackends.first { $0.agent == agent } }
    private var profiles: [NativeBackendProfile] { (catalog ?? agentEntry)?.profiles ?? [] }
    private var keys: [String] { profiles.isEmpty ? [""] : profiles.map(\.id) }
    private func choice(_ entry: NativeBackendCatalogEntry) -> NewSessionChoice {
        NativeConfigurationSummary.choice(catalog: entry, draft: draft, settings: activeSettings)
    }
    private var effectiveProfile: String {
        draft.profileID ?? (catalog ?? agentEntry).flatMap { choice($0).profileId } ?? profiles.first { $0.isDefault?.boolValue == true }?.id ?? keys[0]
    }
    private var selectedCatalog: NativeBackendCatalogEntry? {
        (fresh ? reader.catalogs[effectiveProfile] : nil) ?? (draft.profileID == nil ? catalog : nil) ?? reader.kept(agent, draft.projectID, effectiveProfile, serverID: serverID)
    }
    private var fresh: Bool { scope != nil && reader.scope == scope }
    private var selection: String? { draft.model ?? selectedCatalog.flatMap { entry in let model = choice(entry).model; return model.isEmpty ? nil : model } }
    private var scope: ModelUsageScope? {
        draft.projectID.map { ModelUsageScope(server: ObjectIdentifier(workbench), linkedServer: serverID, backend: agent, project: $0, profiles: keys, retry: reader.retries, availability: usageAvailability(workbench, serverID: serverID)) }
    }

    /// A linked server's choice names and draws its Agents by that server.
    var body: some View { panel.environment(\.agentServer, serverID) }

    @ViewBuilder private var panel: some View {
        ModelPanel(agents: agents.map { .init(value: $0.agent, title: workbench.agentLabel($0.agent, serverID: serverID), mark: $0.agent) },
                   agent: Binding(get: { agent }, set: pickAgent),
                   groups: groups, selection: selection, loading: loading || reader.loading || !fresh,
                   error: error ?? agentsError, retry: retryRead,
                   note: note, caption: sourceLabel, enabled: (catalog ?? agentEntry)?.available == true,
                   usageWorkbench: serverID.isEmpty ? workbench : nil,
                   onUsageChanged: { group, target in
                       guard target.profileId == group.id, AgentID.wire(target.backendId) == agent, let scope else { return }
                       Task { await reader.refreshUsage(workbench: workbench, scope: scope, key: group.id) }
                   },
                   pick: { group, model in
                       guard let picked = (fresh ? reader.catalogs[group.id] : nil) ?? (group.id == effectiveProfile ? catalog : nil) ?? reader.kept(agent, draft.projectID, group.id, serverID: serverID) else { return }
                       let remembered = activeSettings?.defaultsFor(agent: agent)?.profileModels?[group.id]
                       apply(picked, profile: group.id, value: pickedSelection(catalog: picked.models, model: model.value, currentSelection: selection, remembered: remembered))
                       close()
                   },
                   parameters: note == nil ? selectedCatalog?.models : nil,
                   choose: { value in if let selectedCatalog { apply(selectedCatalog, profile: effectiveProfile, value: value) } },
                   more: more)
            .accessibilityElement(children: .contain).accessibilityIdentifier("newTaskModelPanel")
            .task(id: ReadKey(scope: scope, ready: catalog?.agent == agent && catalog?.capabilities.supportsModelSelection == true)) {
                guard let scope, catalog?.agent == agent, catalog?.capabilities.supportsModelSelection == true else { return }
                await reader.load(workbench: workbench, agent: agent, projectID: scope.project, keys: keys, first: effectiveProfile, scope: scope, serverID: serverID)
            }
    }

    private struct ReadKey: Hashable { let scope: ModelUsageScope?; let ready: Bool }

    private var agentsError: String? { (catalog ?? agentEntry) == nil ? workbench.backendError(for: serverID) : nil }
    private func retryRead() {
        if error != nil { retry?() }
        else if agentsError != nil {
            Task {
                if serverID.isEmpty { await workbench.loadBackends() }
                else { await workbench.loadRemoteConfig(serverID: serverID, reload: true) }
            }
        }
        else { reader.retries += 1 }
    }

    private var note: String? {
        if draft.projectID == nil { return String(localized: "请先选择项目，再读取该项目可用的模型。", bundle: .riffet) }
        guard let catalog, !loading else { return nil }
        if !catalog.available { return catalog.reason ?? String(localized: "此 Agent 当前不可用", bundle: .riffet) }
        if !catalog.capabilities.supportsModelSelection { return String(localized: "此 Agent 使用它自己的默认模型。改变模型需要在 Mac 上的 Agent 中操作。", bundle: .riffet) }
        return nil
    }

    private var groups: [ModelPanelGroup] {
        guard note == nil, (catalog ?? agentEntry)?.agent == agent else { return [] }
        let fresh = self.fresh
        let effectiveProfile = self.effectiveProfile
        let profiles = self.profiles
        return keys.map { key in
            let entry = (fresh ? reader.catalogs[key] : nil)
                ?? (key == effectiveProfile ? catalog : nil)
                ?? reader.kept(agent, draft.projectID, key, serverID: serverID)
            return ModelPanelGroup(id: key, title: profiles.first { $0.id == key }?.name, models: entry?.models ?? [],
                                   isCurrent: key == effectiveProfile, usage: (fresh ? reader.usage(key) : nil) ?? reader.keptUsage(agent, draft.projectID, key, serverID: serverID, base: workbench.baseURL.absoluteString),
                                   unavailable: entry.flatMap { $0.available ? nil : $0.reason ?? String(localized: "不可用", bundle: .riffet) },
                                   failure: fresh ? reader.failures[key] : nil)
        }
    }

    private func pickAgent(_ id: String) {
        guard id != agent, let chosen = agents.first(where: { $0.agent == id && $0.available }) else { return }
        draft.backendName = id
        draft.profileID = nil; draft.model = nil; draft.mode = nil; draft.approval = nil
        if !serverID.isEmpty {
            let savedProfile = activeSettings?.defaultsFor(agent: chosen.agent)?.profileId
            workbench.rememberRemoteHome(serverID: serverID, agent: chosen.agent, profileID: savedProfile)
        }
    }

    private func apply(_ entry: NativeBackendCatalogEntry, profile: String, value: String) {
        guard let projectID = draft.projectID else { return }
        if !serverID.isEmpty {
            workbench.rememberRemoteHome(serverID: serverID, agent: agent, profileID: profile.isEmpty ? nil : profile)
        }
        NativeConfigurationSummary.pickNewTaskModel(workbench: workbench, draft: draft, agent: agent, catalog: entry, projectID: projectID,
                                                    profileID: profile.isEmpty ? nil : profile, value: value, remember: !assistant && serverID.isEmpty)
    }
}

// MARK: - Conversation

/// A conversation's model chip: its provider and the ones it can continue on, the model and its
/// parameters. A pick is sent at once; a failure is reported as a toast, since the panel has closed.
struct SessionModelPanel: View {
    let workbench: Workbench
    let session: Session
    /// What the page has already read, shown until this panel's own read answers.
    var catalog: NativeBackendCatalogEntry?
    let more: () -> AnyView
    let close: () -> Void
    @State private var loaded: NativeBackendCatalogEntry?
    @State private var error: String?
    @State private var loading = true
    @State private var pending = false
    /// The quota last read for this provider, so its line is there from the first frame instead of arriving late.
    @State private var usageRead: (key: String, value: NativeBackendUsage)?

    init(workbench: Workbench, session: Session, catalog: NativeBackendCatalogEntry? = nil, more: @escaping () -> AnyView, close: @escaping () -> Void) {
        self.workbench = workbench; self.session = session; self.catalog = catalog; self.more = more; self.close = close
        let storedKey = Self.usageKey(session, workbench: workbench)
        let key = storedKey + "|" + usageAvailability(workbench, serverID: workbench.serverOf(session.id))
        let stored = ModelPanelMemoryCache.shared.usage(for: storedKey)
        _usageRead = State(initialValue: stored.map { (key, $0) })
    }

    /// Shared with the new-conversation panel: the same provider in the same project.
    private static func usageKey(_ session: Session, workbench: Workbench) -> String {
        ProfileCatalogs.storeKey(session.agentID, session.projectId, session.backendProfileId ?? "",
                                 serverID: workbench.serverOf(session.id), base: workbench.baseURL.absoluteString)
    }

    private var usageKey: String {
        Self.usageKey(current, workbench: workbench) + "|" + usageAvailability(workbench, serverID: workbench.serverOf(current.id))
    }
    private var usage: NativeBackendUsage? { usageRead?.key == usageKey ? usageRead?.value : nil }

    private var current: Session { workbench.selected?.id == session.id ? workbench.selected ?? session : workbench.listedSession(session.id) ?? session }
    private var shown: NativeBackendCatalogEntry? { loaded ?? catalog }
    private var selection: String? { current.model ?? shown?.defaultModel }
    private var archived: Bool { current.archivedAt != nil }

    var body: some View {
        ModelPanel(groups: groups, selection: selection, loading: loading, error: shown == nil ? error : nil, retry: { Task { await load() } },
                   note: note, caption: current.state.isActive && note == nil ? String(localized: "修改将在 Agent 下次空闲时应用。", bundle: .riffet) : nil,
                   enabled: !pending && !archived,
                   usageWorkbench: workbench.serverOf(current.id).isEmpty ? workbench : nil,
                   onUsageChanged: { group, target in
                       guard target.profileId == group.id, AgentID.wire(target.backendId) == current.agentID,
                             current.backendProfileId == nil || current.backendProfileId == group.id else { return }
                       let key = Self.usageKey(current, workbench: workbench)
                       Task {
                           await ModelPanelMemoryCache.shared.invalidateUsage(for: key)
                           guard key == Self.usageKey(current, workbench: workbench) else { return }
                           await loadUsage()
                       }
                   },
                   pick: { group, model in
                       let value = pickedSelection(catalog: group.models, model: model.value, currentSelection: group.isCurrent ? selection : nil, remembered: nil)
                       let id = session.id
                       if group.isCurrent { send { api in try await api.nativeSetModel(id: id, model: value) } }
                       else { send { api in try await api.nativeSwitchProfile(id: id, backendProfileId: group.id, model: value) } }
                       close()
                   },
                   parameters: note == nil ? shown?.models : nil,
                   choose: { value in let id = session.id; send { api in try await api.nativeSetModel(id: id, model: value) } },
                   more: more)
            .accessibilityElement(children: .contain).accessibilityIdentifier("sessionModelPanel")
            .task { await load() }
            .task(id: usageKey) { await loadUsage() }
    }

    private var note: String? {
        guard let shown else { return nil }
        return shown.capabilities.supportsModelSelection ? nil : String(localized: "此 Agent 不支持在客户端切换模型。", bundle: .riffet)
    }

    /// The current provider plus the ones the conversation can continue on, in catalog order.
    private var groups: [ModelPanelGroup] {
        guard let shown, note == nil else { return [] }
        let currentID = current.backendProfileId ?? shown.profiles.first { $0.isDefault?.boolValue == true }?.id ?? ""
        func name(_ id: String, _ fallback: String) -> String { shown.profiles.first { $0.id == id }?.name ?? fallback }
        var all = [ModelPanelGroup(id: currentID, title: name(currentID, currentID), models: shown.models, isCurrent: true, usage: usage)]
        for item in shown.continuations where item.profile.id != currentID {
            all.append(ModelPanelGroup(id: item.profile.id, title: name(item.profile.id, item.profile.name), models: item.models, isCurrent: false))
        }
        let order = shown.profiles.map(\.id)
        return all.enumerated().sorted { a, b in
            let l = order.firstIndex(of: a.element.id) ?? Int.max, r = order.firstIndex(of: b.element.id) ?? Int.max
            return l == r ? a.offset < b.offset : l < r
        }.map(\.element)
    }

    @MainActor private func load() async {
        loading = true; error = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            guard let api = workbench.api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
            let value = try await api.sessionCatalog(id: session.id)
            try Task.checkCancellation()
            loaded = value
        } catch is CancellationError { return }
        catch { self.error = error.riffetMessage }
    }

    @MainActor private func loadUsage() async {
        let key = usageKey
        let storeKey = Self.usageKey(current, workbench: workbench)
        let cache = ModelPanelMemoryCache.shared
        await cache.prepare(usageKeys: [storeKey], includeCatalogs: false)
        guard !Task.isCancelled, key == usageKey else { return }
        usageRead = cache.usage(for: storeKey).map { (key, $0) }
        guard workbench.list.linkedStatusOf(serverId: workbench.serverOf(current.id)) != .offline, let api = workbench.api else { return }
        do {
            let value = try await api.agentUsage(agentId: current.agentID, projectId: nil, profileId: nil, sessionId: current.id, global: false)
            try Task.checkCancellation()
            guard key == usageKey else { return }
            usageRead = (key, value)
            await ModelPanelMemoryCache.shared.saveUsage(withoutUsageSupplement(usage: value) ?? value, for: storeKey)
        } catch { /* Unknown quota does not prevent choosing a model. */ }
    }

    /// One change at a time; the store takes the answer, the toast the refusal.
    private func send(_ action: @escaping (RiffetApi) async throws -> Session) {
        guard !pending, !archived else { return }
        pending = true
        let id = session.id
        Task { @MainActor in
            defer { pending = false }
            do {
                guard let api = workbench.api else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
                let updated = try await action(api)
                guard updated.id == id else { throw ClientFailure(String(localized: "服务器返回了其他会话，配置未确认", bundle: .riffet)) }
                workbench.store.applySession(session: updated)
            } catch { RiffetToastCenter.shared.error(error.riffetMessage) }
        }
    }
}

// MARK: - Catalogs per provider

/// The Kotlin stores decode and rewrite their retained lists. Keep those mutable lists on one actor.
private actor ModelPanelStorage {
    private let catalogs = ModelCatalogStore(preferences: createAppPreferences())
    private let usage = ModelUsageStore(preferences: createAppPreferences())

    func read(usageKeys: [String], includeCatalogs: Bool) -> ([String: NativeBackendCatalogEntry]?, [String: NativeBackendUsage?]) {
        let figures = Dictionary(uniqueKeysWithValues: usageKeys.map { ($0, usage.load(scope: $0)) })
        return (includeCatalogs ? catalogs.loadAll() : nil, figures)
    }

    func saveCatalog(_ entry: NativeBackendCatalogEntry, for key: String) { catalogs.save(scope: key, catalog: entry) }
    func saveUsage(_ value: NativeBackendUsage, for key: String) { usage.save(scope: key, usage: value) }
    func invalidateUsage(for key: String) { usage.invalidate(scope: key) }
}

/// A synchronous snapshot for rendering. Only the panel's loading tasks access storage.
@MainActor
private final class ModelPanelMemoryCache {
    static let shared = ModelPanelMemoryCache()
    private let storage = ModelPanelStorage()
    private var catalogs: [String: NativeBackendCatalogEntry]?
    private var usages: [String: NativeBackendUsage?] = [:]

    private init() {
        CacheRegistry.shared.register("model-panel.memory", limit: 0, evictsOnBackground: false) { [weak self] in
            Task { @MainActor in self?.clear() }
        }
    }

    func clear() {
        catalogs = nil
        usages.removeAll(keepingCapacity: false)
    }

    /// Only the first visit needs the stored snapshot. Never wait for it while drawing a chip.
    func prepare(usageKeys: [String], includeCatalogs: Bool) async {
        if usages.count > Int(BudgetsKt.MODEL_PICKER_BUDGET_STORED_SCOPES) * 2 {
            usages.removeAll(keepingCapacity: true)
        }
        let readCatalogs = includeCatalogs && catalogs == nil
        let missing = usageKeys.filter { usages[$0] == nil }
        guard readCatalogs || !missing.isEmpty else { return }
        let (saved, figures) = await storage.read(usageKeys: missing, includeCatalogs: readCatalogs)
        guard !Task.isCancelled else { return }
        if catalogs == nil { catalogs = saved }
        // A newer response or invalidation can arrive while the disk read is in flight.
        usages.merge(figures) { current, _ in current }
    }

    func catalog(for key: String) -> NativeBackendCatalogEntry? { catalogs?[key] }

    func saveCatalog(_ entry: NativeBackendCatalogEntry, for key: String) async {
        guard entry.available, !entry.models.isEmpty else { return }
        catalogs?[key] = entry
        await storage.saveCatalog(entry, for: key)
    }

    func usage(for key: String) -> NativeBackendUsage? { usages[key] ?? nil }

    func saveUsage(_ usage: NativeBackendUsage, for key: String) async {
        usages[key] = usage
        await storage.saveUsage(usage, for: key)
    }

    func invalidateUsage(for key: String) async {
        usages[key] = .some(nil)
        await storage.invalidateUsage(for: key)
    }
}

/// Provider catalogs and quotas load concurrently within each phase for the selected agent and project.
@MainActor @Observable final class ProfileCatalogs {
    var catalogs: [String: NativeBackendCatalogEntry] = [:]
    var failures: [String: String] = [:]
    var loading = true
    /// Bumped by a retry, so the reading task restarts.
    var retries = 0
    /// What the catalogs and failures were read for.
    private(set) var scope: ModelUsageScope?
    private var usages: (scope: ModelUsageScope, values: [String: NativeBackendUsage])?

    func usage(_ key: String) -> NativeBackendUsage? { usages?.values[key] }
    func keptUsage(_ agent: String, _ projectID: String?, _ key: String, serverID: String, base: String) -> NativeBackendUsage? {
        guard let projectID else { return nil }
        return ModelPanelMemoryCache.shared.usage(for: Self.storeKey(agent, projectID, key, serverID: serverID, base: base))
    }

    /// How an Agent is written in the keys this device stored: a built-in by its Kotlin name, as before plugin Agents.
    static func agentKey(_ agent: String) -> String { AgentID.builtin(agent)?.name ?? agent }
    static func storeKey(_ agent: String, _ projectID: String, _ key: String, serverID: String = "", base: String? = nil) -> String {
        let scope = "\(agentKey(agent))|\(projectID)|\(key)"
        if let base { return "\(base)|\(serverID)|\(scope)" }
        return serverID.isEmpty ? scope : "\(serverID)|\(scope)"
    }
    func kept(_ agent: String, _ projectID: String?, _ key: String, serverID: String = "") -> NativeBackendCatalogEntry? {
        guard let projectID else { return nil }
        return ModelPanelMemoryCache.shared.catalog(for: Self.storeKey(agent, projectID, key, serverID: serverID))
    }

    func load(workbench: Workbench, agent: String, projectID: String, keys: [String], first: String, scope: ModelUsageScope, serverID: String = "") async {
        loading = true; failures = [:]; catalogs = [:]
        if self.scope != scope { usages = nil }
        self.scope = scope
        defer { if !Task.isCancelled, self.scope == scope { loading = false } }
        let base = workbench.baseURL.absoluteString
        let usageKeys = keys.map { Self.storeKey(agent, projectID, $0, serverID: serverID, base: base) }
        await ModelPanelMemoryCache.shared.prepare(usageKeys: usageKeys, includeCatalogs: true)
        guard !Task.isCancelled, self.scope == scope else { return }
        seedUsage(agent: agent, projectID: projectID, keys: keys, scope: scope, serverID: serverID, base: base)
        guard let api = workbench.apiForServer(serverID) else { for key in keys { failures[key] = String(localized: "未连接服务器", bundle: .riffet) }; return }
        let ordered = keys.contains(first) ? [first] + keys.filter { $0 != first } : keys
        await withTaskGroup(of: (String, Result<NativeBackendCatalogEntry, Error>).self) { group in
            for key in ordered {
                group.addTask {
                    do {
                        let entry = try await api.agentCatalog(agentId: agent, profileId: key.isEmpty ? nil : key, projectId: projectID, allModels: false, global: false)
                        return (key, .success(entry))
                    } catch {
                        return (key, .failure(error))
                    }
                }
            }
            for await (key, outcome) in group {
                if Task.isCancelled || self.scope != scope { return }
                switch outcome {
                case let .success(entry):
                    catalogs[key] = entry
                    let storeKey = Self.storeKey(agent, projectID, key, serverID: serverID)
                    await ModelPanelMemoryCache.shared.saveCatalog(entry, for: storeKey)
                case let .failure(error):
                    if !(error is CancellationError) { failures[key] = error.riffetMessage }
                }
            }
        }
        if Task.isCancelled || self.scope != scope { return }
        await loadUsage(workbench: workbench, agent: agent, projectID: projectID, keys: ordered, scope: scope, serverID: serverID)
    }

    private func seedUsage(agent: String, projectID: String, keys: [String], scope: ModelUsageScope, serverID: String, base: String) {
        guard usages?.scope != scope else { return }
        usages = (scope, Dictionary(uniqueKeysWithValues: keys.compactMap { key in ModelPanelMemoryCache.shared.usage(for: Self.storeKey(agent, projectID, key, serverID: serverID, base: base)).map { (key, $0) } }))
    }

    func refreshUsage(workbench: Workbench, scope: ModelUsageScope, key: String) async {
        guard usages?.scope == scope else { return }
        let storedKey = Self.storeKey(scope.backend, scope.project, key, serverID: scope.linkedServer, base: workbench.baseURL.absoluteString)
        usages?.values[key] = withoutUsageSupplement(usage: usages?.values[key])
        await ModelPanelMemoryCache.shared.invalidateUsage(for: storedKey)
        guard !Task.isCancelled, usages?.scope == scope else { return }
        await loadUsage(workbench: workbench, agent: scope.backend, projectID: scope.project, keys: [key], scope: scope, serverID: scope.linkedServer)
    }

    private func loadUsage(workbench: Workbench, agent: String, projectID: String, keys: [String], scope: ModelUsageScope, serverID: String = "") async {
        func storeKey(_ key: String) -> String { Self.storeKey(agent, projectID, key, serverID: serverID, base: workbench.baseURL.absoluteString) }
        seedUsage(agent: agent, projectID: projectID, keys: keys, scope: scope, serverID: serverID, base: workbench.baseURL.absoluteString)
        guard workbench.list.linkedStatusOf(serverId: serverID) != .offline, let api = workbench.apiForServer(serverID) else { return }
        await withTaskGroup(of: (String, NativeBackendUsage?).self) { group in
            for key in keys {
                group.addTask {
                    let value = try? await api.agentUsage(agentId: agent, projectId: projectID, profileId: key.isEmpty ? nil : key, sessionId: nil, global: false)
                    return (key, value)
                }
            }
            for await (key, value) in group {
                if Task.isCancelled || usages?.scope != scope { return }
                guard let value else { continue }
                usages?.values[key] = value
                await ModelPanelMemoryCache.shared.saveUsage(withoutUsageSupplement(usage: value) ?? value, for: storeKey(key))
            }
        }
    }
}

@MainActor
func usageAvailability(_ workbench: Workbench, serverID: String) -> String {
    if !serverID.isEmpty { return workbench.list.linkedStatusOf(serverId: serverID)?.name ?? "" }
    return "\(workbench.list.unreachable)|\(workbench.list.backendRevision)|" + workbench.plugins.directory.plugins.filter(\.enabled).map(\.id).joined(separator: "|")
}
