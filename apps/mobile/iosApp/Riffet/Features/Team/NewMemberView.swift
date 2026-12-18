import SwiftUI
import RiffetKit

/// 新建或编辑成员 (mobile.md §2.3, §9.12): an edit page in a sheet. Create keeps the original
/// 新建 form; the edit initializer opens on the member snapshot and saves only the fields that changed.
struct NewMemberView: View {
    let workbench: Workbench
    /// Opens the member that was made or saved.
    let onCreated: (String) -> Void
    /// The opening snapshot in edit mode, pinned in state so a parent re-render never replaces it; nil for create.
    @State private var snapshot: AgentMember?

    @State private var emoji = NewMemberView.emojis[0]
    @State private var name = ""
    @State private var instructions = ""
    @State private var descriptionText = ""
    @State private var scope = "personal"
    @State private var projectID: String?
    @State private var sessionMode = "continuous"
    /// The reader chose the session mode; until then it follows the scope.
    @State private var modeChosen = false
    @State private var projects = false
    @State private var toolsOpen = false
    @State private var toolDevices = ToolDevices()
    @State private var modelPanel = false
    @State private var catalog: NativeBackendCatalogEntry?
    @State private var loading = false
    @State private var catalogError: String?
    @State private var error: String?

    // Edit-only configuration, initialized from the snapshot and never defaulted.
    @State private var capabilities = AgentMemberCapabilities(workspace: false, orchestrate: true, delegations: true, workbenchAdmin: false)
    @State private var dispatch = "edits"
    @State private var consolidation = true
    @State private var dailyRunsText = "30"
    @State private var toolGroups: [String] = []
    /// The scope/project rows were actively changed; otherwise the opening `member.scope` is sent verbatim
    /// (a multi-project binding or a project absent from the current list must not be collapsed).
    private var bindingChanged: Bool {
        guard let member = snapshot else { return false }
        return scope != member.scope.kind ||
            (scope == "project" && projectID != (member.scope.projectIds?.first ?? member.projectId))
    }

    @Environment(\.palette) private var palette

    private static let avatarSide: CGFloat = 80
    private static let emojis = ["🙂", "🧪", "📦", "📈", "📚", "🛠️", "🧭", "🔍", "✍️", "🎯", "🧠", "🌱"]
    private static let maxDailyRuns = 200
    private static let maxNameLength = 48
    private static let maxDescriptionLength = 300

    /// The Agent and model picks, held apart from any conversation's draft.
    private var draftKey: String { snapshot.map { "team.edit-member.\($0.id)" } ?? "team.new-member" }
    private var draft: MessageDraft { workbench.drafts.draft(draftKey) }
    private var offered: [NativeBackendCatalogEntry] { workbench.memberBackends }
    /// The Agent's wire id.
    private var agent: String {
        let picked = AgentID.normalized(draft.backendName)
        return offered.first { $0.agent == picked }?.agent ?? offered.first { $0.available }?.agent ?? offered.first?.agent ?? "claude"
    }
    /// Models are read in a project: the chosen one, else an active assistant project or any active project.
    private var contextProject: String? {
        if let member = snapshot {
            if scope == "project" { return projectID }
            // A personal/global member's catalog belongs to its own standing assistant project.
            return member.projectId
        }
        return scope == "project" ? projectID
            : workbench.list.projects.first(where: { $0.isAssistant && $0.archivedAt == nil && workbench.serverOf($0.id).isEmpty })?.id
                ?? workbench.list.projects.first(where: { $0.archivedAt == nil && workbench.serverOf($0.id).isEmpty })?.id
    }
    private var contextKey: String { "\(agent)|\(draft.profileID ?? "")|\(contextProject ?? "")|\(workbench.list.backendRevision)" }
    private var nameTrimmed: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var descriptionTrimmed: String { descriptionText.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var nameLength: Int { nameTrimmed.utf16.count }
    private var descriptionLength: Int { descriptionTrimmed.utf16.count }
    private var nameValid: Bool { (1...Self.maxNameLength).contains(nameLength) }
    private var descriptionValid: Bool { descriptionLength <= Self.maxDescriptionLength }
    private var dailyRuns: Int? {
        let text = dailyRunsText.trimmingCharacters(in: .whitespaces)
        guard let value = Int(text), (1...Self.maxDailyRuns).contains(value) else { return nil }
        return value
    }
    private var canSave: Bool {
        guard nameValid else { return false }
        guard descriptionValid else { return false }
        if scope == "project" && projectID == nil { return false }
        if snapshot != nil && dailyRuns == nil { return false }
        return true
    }
    @ViewBuilder private var nameFooter: some View {
        if nameLength > Self.maxNameLength {
            Text(String(localized: "名称最多 48 个字符", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.warning)
        }
    }
    @ViewBuilder private var descriptionFooter: some View {
        if descriptionLength > Self.maxDescriptionLength {
            Text(String(localized: "简介最多 300 字", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.warning)
        }
    }

    // MARK: Initializers

    /// The original create entry point.
    init(workbench: Workbench, onCreated: @escaping (String) -> Void) {
        self.workbench = workbench
        self.onCreated = onCreated
        _snapshot = State(initialValue: nil)
    }

    /// Edit an existing member, seeded from the snapshot opened with.
    init(workbench: Workbench, member: AgentMember, onCreated: @escaping (String) -> Void) {
        self.workbench = workbench
        self.onCreated = onCreated
        _snapshot = State(initialValue: member)
        _emoji = State(initialValue: member.avatar?.kind == "emoji" ? (member.avatar?.value ?? "") : "")
        _name = State(initialValue: member.name)
        _descriptionText = State(initialValue: member.description_ ?? "")
        _scope = State(initialValue: member.scope.kind)
        _projectID = State(initialValue: member.scope.kind == "project" ? (member.scope.projectIds?.first ?? member.projectId) : nil)
        _sessionMode = State(initialValue: member.sessionMode)
        _modeChosen = State(initialValue: true)
        _capabilities = State(initialValue: member.capabilities)
        _dispatch = State(initialValue: member.dispatch ?? "edits")
        _consolidation = State(initialValue: member.memory.consolidation)
        _dailyRunsText = State(initialValue: "\(member.budget.dailyRuns)")
        _toolGroups = State(initialValue: member.toolGroups ?? [])
    }

    /// Seeds the model pick from the opening snapshot once, after the view exists; init must not touch
    /// the shared draft because SwiftUI re-runs init on parent redraws and would reset a live pick.
    private func seedDraftFromSnapshot() {
        guard let member = snapshot else { return }
        draft.backendName = member.target?.backendId
        draft.profileID = member.target?.profileId
        draft.model = member.target?.model
    }

    /// The raw Agent/profile/model picks differ from the opening snapshot; resolution happens only on save.
    private var targetChanged: Bool {
        guard let member = snapshot else { return false }
        return draft.backendName != member.target?.backendId
            || draft.profileID != member.target?.profileId
            || draft.model != member.target?.model
    }

    // MARK: Dirty tracking (edit)

    private var emojiBaseline: String? {
        guard snapshot?.avatar?.kind == "emoji" else { return nil }
        return snapshot?.avatar?.value
    }
    /// Keep a picture avatar until an emoji is explicitly chosen.
    private var emojiChanged: Bool {
        guard snapshot != nil else { return false }
        return emoji != (emojiBaseline ?? "")
    }
    private var toolGroupsChanged: Bool {
        guard let member = snapshot else { return false }
        return toolGroups != (member.toolGroups ?? [])
    }
    private var editDirty: Bool {
        guard let member = snapshot else { return false }
        if nameTrimmed != member.name { return true }
        if descriptionTrimmed != (member.description_ ?? "") { return true }
        if emojiChanged { return true }
        if bindingChanged { return true }
        if sessionMode != member.sessionMode { return true }
        if targetChanged { return true }
        if capabilities.workspace != member.capabilities.workspace
            || capabilities.orchestrate != member.capabilities.orchestrate
            || capabilities.delegations != member.capabilities.delegations
            || capabilities.workbenchAdmin != member.capabilities.workbenchAdmin { return true }
        if dispatch != (member.dispatch ?? "edits") { return true }
        if consolidation != member.memory.consolidation { return true }
        if dailyRunsText != "\(member.budget.dailyRuns)" { return true }
        if toolGroupsChanged { return true }
        return false
    }

    var body: some View {
        RiffetEditPage(title: snapshot == nil ? String(localized: "新建成员", bundle: .riffet) : String(localized: "编辑成员", bundle: .riffet),
                       saveTitle: snapshot == nil ? String(localized: "创建", bundle: .riffet) : String(localized: "保存", bundle: .riffet),
                       dirty: snapshot == nil ? !name.isEmpty : editDirty, canSave: canSave, save: save) {
            avatarSection
            Section { RiffetField(prompt: String(localized: "名称", bundle: .riffet), text: $name) } footer: { nameFooter }
            if snapshot == nil {
                Section {
                    RiffetField(prompt: String(localized: "职责", bundle: .riffet), text: $instructions, axis: .vertical)
                        .lineLimit(3...10)
                } footer: { Text(String(localized: "写进它的 AGENTS.md", bundle: .riffet)).riffetFont(.caption).foregroundStyle(palette.fg3) }
            } else {
                Section {
                    RiffetField(prompt: String(localized: "简介", bundle: .riffet), text: $descriptionText, axis: .vertical)
                        .lineLimit(2...6)
                } footer: { descriptionFooter }
            }
            scopeSection
            if snapshot != nil {
                MemberConfigCapabilitiesSection(projectScope: scope == "project", capabilities: $capabilities, dispatch: $dispatch)
                memorySection
                runsSection
                Section {
                    Button { toolsOpen = true } label: {
                        SettingsRowLabel(title: String(localized: "工具组", bundle: .riffet),
                                         value: ToolsPick.summary(toolGroups))
                    }
                }
            }
            if let error { RiffetNotice.section(.error, error) }
        }
        .sheet(isPresented: $toolsOpen) {
            NavigationStack {
                ToolsPickerPage(
                    value: toolGroups, devices: toolDevices.devices, onChange: { toolGroups = $0 },
                    plugins: toolDevices.plugins, servers: workbench.list.servers,
                    linkedStatus: workbench.list.linkedStatus, agents: true, allowServers: true
                )
                .readsToolDevices(toolDevices, workbench: workbench, enabled: true)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(String(localized: "完成", bundle: .riffet)) { toolsOpen = false }
                    }
                }
            }
        }
        .sheet(isPresented: $projects) {
            // Team config lives on the entry server; linked-server projects are not bindable here.
            ProjectSheet(workbench: workbench, selection: projectID, serverID: "") { picked in
                guard let picked else { return }
                // Re-picking the bound project is not an edit: keep a multi-project binding verbatim.
                projectID = picked.id
            }
        }
        .riffetPanelSheet(isPresented: $modelPanel) {
            NewTaskModelPanel(workbench: workbench, draft: draft, catalog: catalog, agent: agent, loading: loading, error: catalogError,
                              retry: { Task { await loadCatalog(reload: true) } }, assistant: true,
                              more: { AnyView(NewTaskOptions(workbench: workbench, draft: draft, catalog: catalog, agent: agent, loading: loading, error: catalogError,
                                                             retry: { Task { await loadCatalog(reload: true) } }, toolDevices: nil, allowTools: false, extensions: nil)) },
                              close: { modelPanel = false })
        }
        .task { seedDraftFromSnapshot() }
        .task(id: contextKey) { await loadCatalog() }
        .onChange(of: contextProject, initial: true) { _, id in if draft.projectID != id { draft.projectID = id } }
        .onChange(of: scope) { _, value in
            if !modeChosen { sessionMode = value == "project" ? "fresh" : "continuous" }
            // Create starts empty and drops a picked Agent that the new scope cannot use; edit keeps the snapshot target.
            if snapshot == nil, value != "project" || !offered.contains(where: { $0.agent == AgentID.normalized(draft.backendName) }) {
                draft.backendName = nil; draft.profileID = nil; draft.model = nil
            }
        }
        .onDisappear { workbench.drafts.discard(draftKey) }
    }

    // MARK: Sections

    private var avatarSection: some View {
        Section {
            HStack {
                Spacer()
                Menu {
                    ForEach(Self.emojis, id: \.self) { value in Button(value) { emoji = value } }
                } label: {
                    if let member = snapshot, emoji.isEmpty {
                        MemberAvatarView(workbench: workbench, member: member, size: Self.avatarSide)
                    } else {
                        Text(emoji).font(.system(size: Self.avatarSide / 2))
                            .frame(width: Self.avatarSide, height: Self.avatarSide)
                            .background(Circle().fill(palette.bgActive)).contentShape(Circle())
                    }
                }.accessibilityLabel(String(localized: "头像", bundle: .riffet))
                Spacer()
            }
            .listRowBackground(Color.clear)
        }
    }

    private var scopeSection: some View {
        Section {
            RiffetPickerRow(title: String(localized: "范围", bundle: .riffet), options: [
                .init(id: "personal", title: String(localized: "个人", bundle: .riffet)),
                .init(id: "project", title: String(localized: "项目", bundle: .riffet)),
                .init(id: "global", title: String(localized: "全局", bundle: .riffet)),
            ], selection: $scope)
            if scope == "project" {
                Button { projects = true } label: {
                    SettingsRowLabel(title: String(localized: "项目", bundle: .riffet), value: workbench.project(projectID)?.name).contentShape(Rectangle())
                }.riffetGroupedPress(first: false, last: false)
            }
            RiffetPickerRow(title: String(localized: "会话", bundle: .riffet), options: [
                .init(id: "continuous", title: String(localized: "连续对话", bundle: .riffet)),
                .init(id: "fresh", title: String(localized: "每次新建", bundle: .riffet)),
            ], selection: Binding(get: { sessionMode }, set: { sessionMode = $0; modeChosen = true }))
            Button { modelPanel = true } label: {
                SettingsRowLabel(title: "Agent", value: NativeConfigurationSummary.shortModel(catalog: catalog, selection: draft.model)).contentShape(Rectangle())
            }.riffetGroupedPress(first: false, last: true)
        }
    }

    private var memorySection: some View {
        Section {
            MemberConfigSwitchRow(title: String(localized: "记忆整理", bundle: .riffet),
                                  detail: String(localized: "每晚，以及主对话压缩前", bundle: .riffet),
                                  isOn: consolidation) { consolidation = $0 }
        } header: {
            RiffetSectionTitle(String(localized: "记忆", bundle: .riffet))
        }
    }

    private var runsSection: some View {
        Section {
            RiffetField(label: String(localized: "每日运行上限", bundle: .riffet), prompt: "30", text: $dailyRunsText)
                .keyboardType(.numberPad)
                .textInputAutocapitalization(.never)
        } footer: {
            let hint = dailyRunsText.trimmingCharacters(in: .whitespaces).isEmpty || dailyRuns != nil
                ? String(localized: "1–200 次", bundle: .riffet)
                : String(localized: "请输入 1–200 的整数", bundle: .riffet)
            Text(hint).riffetFont(.caption).foregroundStyle(dailyRuns == nil && !dailyRunsText.isEmpty ? palette.warning : palette.fg3)
        }
    }

    // MARK: Catalog

    private func loadCatalog(reload: Bool = false) async {
        guard let projectID = contextProject else { catalog = nil; loading = false; return }
        let key = contextKey
        if !reload, let cached = workbench.cachedCatalog(agent, profileID: draft.profileID, projectID: projectID) {
            catalog = cached; loading = false; catalogError = nil
        } else { loading = true; catalogError = nil }
        do {
            let loaded = try await workbench.loadCatalog(agent, profileID: draft.profileID, projectID: projectID, reload: reload)
            guard contextKey == key else { return }
            catalog = loaded; loading = false
        } catch is CancellationError {
            if contextKey == key { loading = false }
        } catch {
            guard contextKey == key else { return }
            catalogError = error.riffetMessage; catalog = nil; loading = false
        }
    }

    // MARK: Save

    private func save() async -> Bool {
        guard let api = workbench.api else { error = String(localized: "未连接服务器", bundle: .riffet); return false }
        error = nil
        if let member = snapshot { return await saveEdit(api: api, member: member) }
        return await saveCreate(api: api)
    }

    private func saveCreate(api: RiffetApi) async -> Bool {
        let choice = catalog.map { NativeConfigurationSummary.choice(catalog: $0, draft: draft, settings: workbench.settings) }
        let target = AgentMemberTarget(backendId: agent, profileId: choice?.profileId ?? draft.profileID, model: (choice?.model).flatMap { $0.isEmpty ? nil : $0 } ?? draft.model, permissionMode: nil)
        let text = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = AgentMemberCreate(name: nameTrimmed, avatar: AgentMemberAvatarInput(kind: "emoji", value: emoji),
                                      instructions: text.isEmpty ? nil : text,
                                      scope: AgentMemberScope(kind: scope, projectIds: scope == "project" ? projectID.map { [$0] } : nil),
                                      sessionMode: sessionMode, target: target)
        do {
            let member = try await api.createTeamMember(input: input)
            workbench.store.applyTeamMember(member: member)
            onCreated(member.id)
            return true
        } catch is CancellationError { return false } catch { self.error = error.riffetMessage; return false }
    }

    private func saveEdit(api: RiffetApi, member: AgentMember) async -> Bool {
        guard nameValid else {
            error = String(localized: "名称最多 48 个字符", bundle: .riffet)
            return false
        }
        guard descriptionValid else {
            error = String(localized: "简介最多 300 字", bundle: .riffet)
            return false
        }
        guard let runs = dailyRuns else {
            error = String(localized: "请输入 1–200 的整数", bundle: .riffet)
            return false
        }
        // The panel resolves the picked provider/model the same way create does; the existing permission mode is kept.
        let target: AgentMemberTarget? = targetChanged ? {
            let choice = catalog.map { NativeConfigurationSummary.choice(catalog: $0, draft: draft, settings: workbench.settings) }
            return AgentMemberTarget(backendId: agent,
                                      profileId: choice?.profileId ?? draft.profileID,
                                      model: (choice?.model).flatMap { $0.isEmpty ? nil : $0 } ?? draft.model,
                                      permissionMode: member.target?.permissionMode)
        }() : nil
        // Untouched scope goes through verbatim: keep every bound project and any project missing from this list.
        let scopeToSend: AgentMemberScope = bindingChanged
            ? AgentMemberScope(kind: scope, projectIds: scope == "project" ? projectID.map { [$0] } : nil)
            : member.scope
        do {
            let updated = try await api.updateTeamMember(
                member: member,
                name: nameTrimmed,
                description: descriptionTrimmed,
                emoji: emojiChanged ? emoji : nil,
                scope: scopeToSend,
                sessionMode: sessionMode,
                target: target,
                capabilities: capabilities,
                dispatch: dispatch,
                consolidation: consolidation,
                dailyRuns: Int32(runs),
                toolGroups: toolGroupsChanged ? toolGroups : nil
            )
            workbench.store.applyTeamMember(member: updated)
            onCreated(updated.id)
            return true
        } catch is CancellationError { return false } catch { self.error = error.riffetMessage; return false }
    }
}
