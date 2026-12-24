import SwiftUI
import RiffetKit

// 辅助模型 and 快速对话: the models the server uses besides an Agent's own, as on Android
// (`AuxiliaryModelsSection.kt`, `QuickChatSection`). Both are server settings, shared by every device.

/// The models behind the profiles' gateways, read once per page.
@MainActor @Observable
final class AuxiliaryModelOptions {
    private(set) var options: [AuxiliaryModelOption]?
    private(set) var error: String?
    func load(_ workbench: Workbench) async {
        guard options == nil, let api = workbench.api else { return }
        do { options = try await api.auxiliaryModels(); error = nil }
        catch is CancellationError {} catch { options = []; self.error = error.riffetMessage.isEmpty ? String(localized: "无法读取可用模型", bundle: .riffet) : error.riffetMessage }
    }
}

/// `profile · model`, as the server's catalog names a choice; the profile id stands in for a missing name.
@MainActor func auxiliaryModelName(_ ref: AuxiliaryModelRef?, options: [AuxiliaryModelOption]?, off: String) -> String {
    guard let ref else { return off }
    let profile = options?.first { $0.agent == ref.agent && $0.profileId == ref.profileId && $0.model == ref.model }?.profileName
    let name = (profile?.isEmpty == false ? profile : nil) ?? ref.profileId
    return name.isEmpty ? ref.model : "\(name) · \(ref.model)"
}

/// Writes one purpose (`title`, `handoff`, `chat`) or clears it, and folds the answer into the store.
@MainActor func saveAuxiliaryModel(_ workbench: Workbench, purpose: String, ref: AuxiliaryModelRef?) async throws {
    guard let api = workbench.api else { return }
    let saved = try await api.setAuxiliaryModel(purpose: purpose, ref: ref)
    workbench.store.applySavedSettings(settings: saved)
}

/// Writes one plugin-declared model use (`<pluginId>/<name>`) or clears it, and folds the answer into the store.
@MainActor func savePluginModel(_ workbench: Workbench, use: String, ref: AuxiliaryModelRef?) async throws {
    guard let api = workbench.api else { return }
    let saved = try await api.setPluginModel(use: use, ref: ref)
    workbench.store.applySavedSettings(settings: saved)
}

struct AuxiliaryModelsView: View {
    let workbench: Workbench
    @State private var catalog = AuxiliaryModelOptions()
    @State private var uses: [ModelUseDeclaration] = []
    var body: some View {
        let models = workbench.settings?.auxiliaryModels
        let hasDefault = models?.default != nil
        let followDefault = String(localized: "跟随默认", bundle: .riffet)
        let off = String(localized: "不使用", bundle: .riffet)
        RiffetForm {
            Section {
                AuxiliaryModelRow(workbench: workbench, catalog: catalog, purpose: "default", title: String(localized: "默认模型", bundle: .riffet),
                                  off: off, current: models?.default)
                AuxiliaryModelRow(workbench: workbench, catalog: catalog, purpose: "title", title: String(localized: "会话标题", bundle: .riffet),
                                  off: hasDefault ? followDefault : String(localized: "只用 CLI 标题", bundle: .riffet), current: models?.title)
                AuxiliaryModelRow(workbench: workbench, catalog: catalog, purpose: "handoff", title: String(localized: "交接摘要", bundle: .riffet),
                                  off: hasDefault ? followDefault : off, current: models?.handoff)
            }
            if !uses.isEmpty {
                Section {
                    ForEach(uses, id: \.id) { use in
                        let useOff = use.fallback == "default"
                            ? followDefault
                            : use.fallback == "chat" ? String(localized: "跟随快速对话", bundle: .riffet) : off
                        AuxiliaryModelRow(workbench: workbench, catalog: catalog, purpose: "chat", title: localizedText(use.title, fallback: use.id),
                                          off: useOff, current: workbench.settings?.pluginModels?[use.id], use: use.id)
                    }
                } header: { RiffetSectionTitle(String(localized: "插件", bundle: .riffet)) }
            }
            if let error = catalog.error { RiffetNotice.section(.error, error) }
        }
        .navigationTitle(String(localized: "辅助模型", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .task { await catalog.load(workbench) }
        .task {
            guard let plugins = try? await workbench.api?.plugins() else { return }
            uses = plugins.filter { $0.enabled }.flatMap { $0.declared?.modelUses ?? [] }
        }
    }
}

struct QuickChatSettingsView: View {
    let workbench: Workbench
    @State private var catalog = AuxiliaryModelOptions()
    @State private var saving = false
    @State private var error: String?
    private static let retention: [Int32] = [1, 3, 7, 14, 30, 0]
    var body: some View {
        let days = workbench.settings?.quickChat?.retentionDays?.int32Value ?? 7
        RiffetForm {
            Section {
                AuxiliaryModelRow(workbench: workbench, catalog: catalog, purpose: "chat", title: String(localized: "默认模型", bundle: .riffet),
                                  off: String(localized: "不设置", bundle: .riffet), current: workbench.settings?.auxiliaryModels?.chat)
                RiffetPickerRow(title: String(localized: "自动归档", bundle: .riffet), options: (Self.retention.contains(days) ? Self.retention : Self.retention + [days]).map {
                    .init(id: $0, title: $0 == 0 ? String(localized: "永不", bundle: .riffet) : String(localized: "\(Int($0)) 天", bundle: .riffet))
                }, selection: Binding(get: { days }, set: { next in Task { await saveRetention(next, current: days) } }))
                .disabled(saving)
            } footer: { Text("置顶或有收藏的对话不会归档") }
            if let message = error ?? catalog.error { RiffetNotice.section(.error, message) }
        }
        .navigationTitle(String(localized: "快速对话", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .task { await catalog.load(workbench) }
    }
    private func saveRetention(_ value: Int32, current: Int32) async {
        guard value != current, !saving, let api = workbench.api else { return }
        saving = true
        defer { saving = false }
        do {
            let saved = try await api.updateQuickChat(retentionDays: KotlinInt(int: value), openMode: nil, presets: nil, resetPresets: false)
            workbench.store.applySavedSettings(settings: saved)
            error = nil
        } catch is CancellationError {} catch { self.error = error.riffetMessage }
    }
}

/// A purpose and its model; opens the list of models grouped by provider.
private struct AuxiliaryModelRow: View {
    let workbench: Workbench
    let catalog: AuxiliaryModelOptions
    let purpose: String
    let title: String
    let off: String
    let current: AuxiliaryModelRef?
    var use: String?
    var body: some View {
        NavigationLink {
            AuxiliaryModelChoice(workbench: workbench, catalog: catalog, purpose: purpose, title: title, off: off, current: current, use: use)
        } label: {
            SettingsRowLabel(title: title, value: auxiliaryModelName(current, options: catalog.options, off: off))
        }
        .disabled(catalog.options == nil)
    }
}

private struct AuxiliaryModelChoice: View {
    let workbench: Workbench
    let catalog: AuxiliaryModelOptions
    let purpose: String
    let title: String
    let off: String
    let current: AuxiliaryModelRef?
    var use: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var saving = false
    @State private var error: String?

    /// Models under their provider, in the catalog's order.
    private var groups: [(name: String, options: [AuxiliaryModelOption])] {
        var order: [String] = []
        var byName: [String: [AuxiliaryModelOption]] = [:]
        for option in catalog.options ?? [] {
            let base = option.profileName.isEmpty ? workbench.agentLabel(option.agent) : option.profileName
            let name = option.transport == "cli-process" ? "\(base) (\(String(localized: "CLI · 较慢", bundle: .riffet)))" : base
            if byName[name] == nil { order.append(name) }
            byName[name, default: []].append(option)
        }
        return order.map { ($0, byName[$0] ?? []) }
    }

    var body: some View {
        RiffetList {
            Section { SettingsCheckRow(title: off, selected: current == nil) { pick(nil) } }
            ForEach(groups, id: \.name) { group in
                Section {
                    ForEach(group.options, id: \.self) { option in
                        SettingsCheckRow(title: option.model, selected: current.map { $0.agent == option.agent && $0.profileId == option.profileId && $0.model == option.model } == true) {
                            pick(AuxiliaryModelRef.companion.of(agentId: option.agent, profileId: option.profileId, model: option.model))
                        }
                    }
                } header: {
                    RiffetSectionTitle(group.name)
                }
            }
            if let error { RiffetNotice.section(.error, error) }
        }
        .disabled(saving)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { if saving { ProgressView() } } }
        .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
    }

    private func pick(_ ref: AuxiliaryModelRef?) {
        guard !saving else { return }
        if ref == current && ref?.agent == current?.agent { dismiss(); return }
        saving = true
        Task {
            defer { saving = false }
            do {
                if let use { try await savePluginModel(workbench, use: use, ref: ref) } else { try await saveAuxiliaryModel(workbench, purpose: purpose, ref: ref) }
                dismiss()
            }
            catch is CancellationError {} catch { self.error = error.riffetMessage }
        }
    }
}

/// 任务看板 (docs/TASK-BOARD.md §10): whether composer conversations open tasks, and the agent and model a new task
/// starts with. Saved at once, on the server, for every device.
struct TaskBoardSettingsView: View {
    let workbench: Workbench
    @State private var saving = false
    @State private var error: String?
    @Environment(\.palette) private var palette

    private static let follow = ""

    var body: some View {
        let saved = workbench.settings?.workItems
        let savedAgent = saved?.agent
        let backend = workbench.backends.first { $0.agent == savedAgent }
        let projectID = workbench.list.projects.first(where: { $0.isAssistant && $0.archivedAt == nil })?.id ?? workbench.projects.first?.id
        let agents = workbench.pickableAgents().filter { $0.available || $0.agent == savedAgent }
        RiffetForm {
            Section {
                Toggle(String(localized: "普通会话", bundle: .riffet), isOn: Binding(
                    get: { saved?.composerSessions?.boolValue == true },
                    set: { on in save { try await $0.setWorkItemComposerSessions(on: on) } }
                )).tint(palette.primary).disabled(saving)
                Toggle(String(localized: "Agent 成员会话", bundle: .riffet), isOn: Binding(
                    get: { saved?.memberComposerSessions?.boolValue == true },
                    set: { on in save { try await $0.setWorkItemMemberComposerSessions(on: on) } }
                )).tint(palette.primary).disabled(saving)
            } header: {
                RiffetSectionTitle(String(localized: "新会话作为任务", bundle: .riffet))
            } footer: {
                Text(String(localized: "仅限你主动新建的会话，模型对话除外。", bundle: .riffet))
            }
            Section {
                RiffetPickerRow(
                    title: String(localized: "默认 Agent", bundle: .riffet),
                    options: [.init(id: Self.follow, title: String(localized: "跟随新会话", bundle: .riffet))] + agents.map { .init(id: $0.agent, title: workbench.agentLabel($0.agent)) },
                    selection: Binding(get: { savedAgent ?? Self.follow }, set: { id in
                        guard id != (savedAgent ?? Self.follow) else { return }
                        save { try await $0.setWorkItemAgentId(agentId: id == Self.follow ? nil : id, profileId: nil, model: nil) }
                    })
                ).disabled(saving)
                if let saved, let backend, let savedAgent, let projectID {
                    NavigationLink {
                        NewTaskModelPicker(workbench: workbench, agent: savedAgent, projectID: projectID, profiles: backend.profiles,
                                           selectedProfileID: saved.profileId, selection: saved.model) { _, profileID, model in
                            save { try await $0.setWorkItemAgentId(agentId: savedAgent, profileId: profileID, model: model) }
                        }
                    } label: {
                        SettingsRowLabel(title: String(localized: "默认模型", bundle: .riffet), value: saved.model?.isEmpty == false ? saved.model : String(localized: "自动", bundle: .riffet))
                    }
                    .disabled(saving)
                }
                // Following the composer, the composer's model is used too: no row for a value that cannot be set.
            }
            RiffetNotice.section(.error, error)
        }
        .navigationTitle(String(localized: "任务看板", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
    }

    private func save(_ write: @escaping (RiffetApi) async throws -> AppSettings) {
        guard !saving, let api = workbench.api else { return }
        saving = true
        Task {
            defer { saving = false }
            do {
                workbench.store.applySavedSettings(settings: try await write(api))
                error = nil
            } catch is CancellationError {} catch { self.error = error.riffetMessage }
        }
    }
}

/// 团队: the capability packs every member shares and the delegations members follow.
struct AssistantSettingsView: View {
    let workbench: Workbench
    @State private var editingProfile = false
    @State private var setup = AssistantSetup()
    @State private var usage: AssistantRunUsage?
    @State private var saving = false
    @State private var error: String?
    @State private var removing: AssistantPack?
    @Environment(\.palette) private var palette

    var body: some View {
        let active = setup.delegations?.filter { $0.state == "active" }.count
        RiffetForm {
            Section {
                Button { editingProfile = true } label: {
                    SettingsRowLabel(title: String(localized: "关于我（USER.md）", bundle: .riffet))
                }
                .disabled(workbench.api == nil)
            }
            if !setup.packs.isEmpty {
                Section {
                    ForEach(setup.packs, id: \.id) { pack in
                        Toggle(isOn: Binding(get: { pack.installed }, set: { on in
                            if !on && !pack.builtIn { removing = pack } else { setPack(pack, on: on) }
                        })) {
                            describedLabel(pack.title, pack.description_)
                        }.tint(palette.primary).disabled(saving)
                    }
                } header: {
                    RiffetSectionTitle(String(localized: "能力包", bundle: .riffet))
                } footer: {
                    Text(String(localized: "个人助理空闲时生效；去掉后记忆保留", bundle: .riffet))
                }
            }
            Section {
                NavigationLink { AssistantDelegationsView(workbench: workbench, setup: setup) } label: {
                    SettingsRowLabel(title: String(localized: "委托", bundle: .riffet), value: spent("delegation") ?? active.map { String(localized: "\($0) 项进行中", bundle: .riffet) })
                }
            }
            RiffetNotice.section(.error, error)
        }
        .confirmationDialog(removing.map { String(localized: "去掉「\($0.title)」？", bundle: .riffet) } ?? "",
                            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
            Button(String(localized: "去掉", bundle: .riffet), role: .destructive) {
                if let pack = removing { setPack(pack, on: false) }
                removing = nil
            }
        } message: { Text(String(localized: "它的文件夹会删除，可以从个人助理目录的提交历史找回", bundle: .riffet)) }
        .navigationTitle(String(localized: "团队", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $editingProfile) {
            if let api = workbench.api { TeamProfileEditor(api: api) }
        }
        .task { await setup.refresh(workbench.api) }
        .task { await loadUsage() }
    }

    private func describedLabel(_ title: String, _ detail: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).riffetFont(.body).foregroundStyle(palette.fg)
            // A switch's note is one line (mobile.md §2.4).
            if let detail, !detail.isEmpty { Text(detail).riffetFont(.caption).foregroundStyle(palette.fg3).lineLimit(1) }
        }
    }

    /// `近 7 天 12 次 · 1.2M tokens`, once the job has had runs.
    private func spent(_ job: String) -> String? {
        guard let usage, let row = usage.jobs.first(where: { $0.job == job }), row.runs > 0 else { return nil }
        let tokens = StatsMathKt.compactCount(value: Double(row.tokens))
        return String(localized: "近 \(Int(usage.days)) 天 \(Int(row.runs)) 次 · \(tokens) tokens", bundle: .riffet)
    }

    private func setPack(_ pack: AssistantPack, on: Bool) {
        guard !saving, let api = workbench.api else { return }
        saving = true
        Task {
            defer { saving = false }
            do { try await setup.setPack(api, id: pack.id, on: on); error = nil }
            catch is CancellationError {} catch { self.error = error.riffetMessage; await setup.refresh(api) }
        }
    }

    private func loadUsage() async {
        guard let api = workbench.api else { return }
        if let value = try? await api.teamRunUsage() { usage = value }
    }
}

private struct TeamProfileEditor: View {
    let api: RiffetApi
    @State private var profile: AgentMemberUserProfile?
    @State private var draft = ""
    @State private var failure: String?
    @State private var reload = 0

    private var length: Int { draft.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count }

    var body: some View {
        RiffetEditPage(
            title: String(localized: "关于我（USER.md）", bundle: .riffet),
            dirty: profile != nil && draft != profile?.text,
            canSave: profile.map { length <= Int($0.maxChars) } ?? false,
            save: save
        ) {
            if let profile {
                RiffetNotice.section(.error, failure)
                Section {
                    TextEditor(text: $draft).riffetFont(.mono)
                        .frame(minHeight: RiffetMetrics.hitTarget * 4)
                } footer: {
                    VStack(alignment: .leading, spacing: RiffetMetrics.footnoteGap) {
                        Text(String(localized: "所有团队成员都能读取，清空后保存会恢复默认模板。", bundle: .riffet))
                        Text(verbatim: "\(length)/\(profile.maxChars)")
                    }
                }
            } else if let failure {
                RiffetNotice.section(.error, failure, actionTitle: String(localized: "重试", bundle: .riffet)) { reload += 1 }
            } else {
                ProgressView()
            }
        }
        .task(id: reload) {
            guard profile == nil else { return }
            failure = nil
            do {
                let saved = try await api.teamUserProfile()
                try Task.checkCancellation()
                profile = saved
                draft = saved.text
            } catch is CancellationError {
                return
            } catch { failure = error.riffetMessage }
        }
    }

    private func save() async -> Bool {
        do {
            _ = try await api.saveTeamUserProfile(text: draft)
            return true
        } catch {
            failure = error.riffetMessage
            return false
        }
    }
}
