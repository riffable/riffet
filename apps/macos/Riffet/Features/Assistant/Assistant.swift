import AppKit
import SwiftUI
import RiffetKit

/// A team member's empty page and shared non-code context helpers (docs/TEAM.md).
/// A personal or global member's conversations live in its own system project (`project.isAssistant`);
/// nothing about project code applies to those conversations.
extension Workbench {
    func isAssistantSession(_ session: Session) -> Bool { project(session.projectId)?.isAssistant == true }

    /// A conversation of a member's own directory is on screen: nothing about project code applies to it.
    var assistantContext: Bool {
        guard !showingHome, page == nil, let selected else { return false }
        return isAssistantSession(selected)
    }

    /// The side panel has nothing to show: a quick chat, or a non-code member conversation without plugin views.
    var inspectorUnavailable: Bool { quickChatContext || (assistantContext && inspectorViews.isEmpty) }

    /// Opens [destination].
    func show(_ destination: WorkbenchPage) {
        if let web = SidebarDestination.native(destination).externalPage(in: self) {
            openSidebarPage(web)
            return
        }
        page = destination
    }
}

// MARK: Empty state

/// A team member's new-conversation page (`Workbench.memberOfPage`): its avatar and name, its composer
/// targeting `member.projectId`, and its 记忆, 规则 and 能力 cards. The first message creates a conversation
/// for the member (`agentMemberId: member.id`) and remembers the chosen Agent/provider/model on the member.
struct AssistantPage: View {
    private struct Choice: Equatable {
        var backendId: String?
        var profileId: String?
        var model: String?
    }

    @Bindable var workbench: Workbench
    @Environment(\.palette) private var palette
    @State private var backend = ""
    @State private var profileId: String?
    @State private var model: String?
    @State private var approval: String?
    @State private var catalog: NativeBackendCatalogEntry?
    @State private var loadedKey: String?
    @State private var catalogError: String?
    @State private var creating = false
    @State private var error: String?
    @State private var setup = AssistantSetup()
    /// Member conversations inherit the member's own `toolGroups`, never regular sessions' UserDefaults.
    @State private var tools = ToolsPickerModel(remember: false)
    @State private var pickedToolGroups: (key: String, groups: [String])?

    private var member: AgentMember? { workbench.memberOfPage }

    var body: some View {
        if let member {
            content(for: member)
        } else {
            Color.clear
                .onAppear { workbench.showHome() }
        }
    }

    private func content(for member: AgentMember) -> some View {
        let composer = workbench.pageModels.composers.model(for: "assistant:\(member.id)")
        let project = workbench.project(member.projectId)
        let pageTitle = member.name
        let key = catalogKey(project: project)
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                VStack(spacing: Space.lg) {
                    MemberAvatar(workbench: workbench, member: member, size: 52)
                    Text(pageTitle)
                        .font(RiffetFont.text(RiffetTextSize.x2xl, weight: .medium))
                        .foregroundStyle(palette.fg)
                        .frame(minHeight: Space.xxl)
                }
                .frame(maxWidth: .infinity)
                .padding(.bottom, Space.xl)
                composerSection(member: member, project: project, composer: composer)
                cards(for: member).padding(.top, Space.xxl)
            }
            .frame(maxWidth: 720)
            .padding(.horizontal, Column.gutter)
            .padding(.top, Space.xxl * 2)
            .padding(.bottom, Space.xxl)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .navigationTitle(pageTitle)
        .pageChrome(.assistant, workbench: workbench, title: pageTitle)
        .onAppear { applyChoice(for: member) }
        .task(id: member.id) { await setup.load(workbench, memberId: member.id) }
        .onChange(of: workbench.backends.map(\.agent)) { _, _ in if backend.isEmpty { applyChoice(for: member) } }
        .onChange(of: savedChoice(for: member)) { _, _ in if backend.isEmpty { applyChoice(for: member) } }
        .task(id: key) { await loadCatalog(project: project) }
        .onDisappear { composer.flushDraft() }
        .assistantSetupSheets(setup, workbench: workbench)
    }

    private func savedChoice(for member: AgentMember) -> Choice {
        Choice(backendId: member.target?.backendId, profileId: member.target?.profileId, model: member.target?.model)
    }

    private func memberToolGroupsKey(for member: AgentMember) -> String {
        "\(member.id)|\((member.toolGroups ?? []).joined(separator: ","))"
    }

    private func hasCustomToolGroups(for member: AgentMember) -> Bool {
        pickedToolGroups?.key == memberToolGroupsKey(for: member)
    }

    private func effectiveToolGroups(for member: AgentMember) -> [String] {
        hasCustomToolGroups(for: member) ? (pickedToolGroups?.groups ?? []) : (member.toolGroups ?? [])
    }

    private func toolsScope(project: Project?) -> String { "\(backend)|\(profileId ?? "")|\(project?.id ?? "")" }

    private func catalogKey(project: Project?) -> String {
        "\(backend)|\(profileId ?? "")|\(project?.id ?? "")|\(workbench.backendRevision)|\(workbench.catalogs.connectionRevision)"
    }

    private func currentCatalog(project: Project?) -> NativeBackendCatalogEntry? {
        loadedKey == catalogKey(project: project) ? catalog : workbench.catalogs.cached(backend, profileId: profileId, projectId: project?.id)
    }

    // MARK: Composer

    private func composerSection(member: AgentMember, project: Project?, composer: ComposerModel) -> some View {
        let activeCatalog = currentCatalog(project: project)
        let key = catalogKey(project: project)
        let scope = toolsScope(project: project)
        let toolGroupsKey = memberToolGroupsKey(for: member)
        return VStack(alignment: .leading, spacing: 0) {
            ComposerView(
                model: composer,
                placeholder: String(localized: "发送消息…"),
                working: false,
                sendState: nil,
                minLines: 3,
                features: ComposerFeatures(enterSends: workbench.settings?.composerEnterBehavior != "newline", menuBelow: true),
                sendEnabled: !creating && project != nil && activeCatalog?.available != false,
                busy: creating,
                onSend: { _ in send(member: member, project: project, composer: composer) },
                onStop: nil,
                upload: { file in try await workbench.upload(file, projectId: project?.id) }
            ) {
                if let catalog = activeCatalog ?? catalog {
                    if catalog.capabilities.supportsPermissionSelection, !catalog.capabilities.permissions.isEmpty {
                        let defaultApproval = catalog.capabilities.defaultPermission.flatMap { id in catalog.capabilities.permissions.first { $0.id == id }?.id }
                            ?? catalog.capabilities.permissions.first?.id ?? ""
                        OptionMenu(title: String(localized: "权限模式"), options: catalog.capabilities.permissions, selection: approval ?? defaultApproval) { approval = $0 }
                            .equatable()
                    }
                    let local = !workbench.isRemoteProject(project)
                    ToolsPicker(
                        model: tools, api: workbench.host.api, capabilities: catalog.capabilities,
                        agent: backend, profileId: profileId, projectId: project?.id,
                        servers: workbench.servers, linkedStatus: workbench.linkedStatus,
                        allowAgents: true, allowLocalTools: local, allowServers: local,
                        groups: effectiveToolGroups(for: member), off: tools.offItems(scope: scope),
                        setGroups: { pickedToolGroups = (key: toolGroupsKey, groups: $0) },
                        setOff: { tools.setOff($0, scope: scope) }
                    )
                }
            } trailing: {
                agentMenu
                if let catalog = activeCatalog ?? catalog, catalog.capabilities.supportsModelSelection {
                    ModelControls(
                        catalog: catalog.models,
                        selection: effectiveModel(project: project),
                        loading: activeCatalog == nil,
                        scope: key,
                        refresh: { await loadCatalog(project: project, reload: true) }
                    ) { value in
                        model = value
                    }
                    .id(key)
                }
            }
            status(project: project)
                .font(RiffetFont.caption)
                .padding(.top, Space.sm)
                .padding(.leading, Space.xs)
        }
    }

    @ViewBuilder
    private func status(project: Project?) -> some View {
        if let catalog = currentCatalog(project: project), !catalog.available {
            Label(catalog.reason ?? String(localized: "\(catalog.label) 当前不可用"), icon: "exclamationmark.triangle").foregroundStyle(palette.danger)
        } else if let error {
            Label(error, icon: "xmark.octagon").foregroundStyle(palette.danger)
        } else if let catalogError {
            HStack(spacing: Space.sm) {
                Text("模型列表加载失败：\(catalogError)").foregroundStyle(palette.danger).lineLimit(3)
                Button("重试") { Task { await loadCatalog(project: project, reload: true) } }.buttonStyle(ChipButtonStyle())
            }
        }
    }

    /// The agent and, when it has several, its provider: the choice the member is started with.
    @ViewBuilder
    private var agentMenu: some View {
        let entries = workbench.backends.filter { AssistantKt.isStandingMemberBackend(entry: $0) }
        NativeChipMenu(text: entries.first { $0.agent == backend }?.label ?? backendLabel(backend), symbol: "sparkle") {
            [.header("Agent")] + entries.map { entry in
                .item(entry.label, subtitle: entry.available ? nil : entry.reason, checked: entry.agent == backend, enabled: entry.available) {
                    select(entry.agent, profile: nil, model: nil)
                }
            }
        }
        let profiles = entries.first { $0.agent == backend }?.profiles ?? []
        if profiles.count > 1 {
            NativeChipMenu(text: profiles.first { $0.id == profileId }?.name ?? profiles.first { $0.isDefault?.boolValue == true }?.name ?? profiles[0].name, symbol: "slider.horizontal.3") {
                [.header(String(localized: "配置"))] + profiles.map { profile in
                    .item(profile.name, checked: profile.id == profileId) {
                        profileId = profile.id
                        model = nil
                    }
                }
            }
        }
    }

    // MARK: Cards

    private func cards(for member: AgentMember) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 200), spacing: Space.sm)], spacing: Space.sm) {
            QuickAction(symbol: "brain", title: String(localized: "记忆"), detail: setup.memoryNote) {
                setup.openMemory(memberId: member.id)
            }
            QuickAction(symbol: "checkmark.shield", title: String(localized: "职责"), detail: setup.instructionsNote) {
                Task { await setup.openRules(workbench, memberId: member.id) }
            }
            QuickAction(symbol: "sparkles", title: String(localized: "能力"), detail: "") {
                setup.openAbilities(workbench, projectId: member.projectId)
            }
            QuickAction(symbol: "gearshape", title: String(localized: "成员设置"), detail: "") {
                setup.settingsMember = member
            }
        }
    }

    // MARK: Choice

    /// The saved agent and model while that agent is still offered and one a standing member runs on; else the first
    /// of `assistantAgents` that can run (`assistantChoice` in `packages/contracts/src/assistant-choice.ts`).
    private func applyChoice(for member: AgentMember) {
        guard backend.isEmpty else { return }
        let saved = savedChoice(for: member)
        if saved.backendId == "traex", !workbench.backends.contains(where: { $0.agent == "traex" && AssistantKt.isStandingMemberBackend(entry: $0) }) {
            select("traex", profile: saved.profileId, model: saved.model)
            return
        }
        guard let entry = workbench.backends.assistantEntry(saved: saved.backendId) else { return }
        // A saved provider and model belong to the saved agent only.
        guard entry.agent == saved.backendId else { return select(entry.agent, profile: nil, model: nil) }
        let profileKept = saved.profileId.map { id in entry.profiles.contains { $0.id == id } } ?? false
        select(entry.agent, profile: profileKept ? saved.profileId : nil, model: profileKept || saved.profileId == nil ? saved.model : nil)
    }

    private func select(_ agent: String, profile: String?, model: String?) {
        backend = agent
        profileId = profile
        self.model = model.flatMap { $0.isEmpty ? nil : $0 }
        approval = workbench.settings?.defaultsFor(agent: agent)?.approval.flatMap { $0.isEmpty ? nil : $0 }
        catalog = nil
        loadedKey = nil
    }

    private func effectiveModel(project: Project?) -> String? {
        let activeCatalog = currentCatalog(project: project)
        let candidate = model ?? activeCatalog?.defaultModel
        guard let candidate, !candidate.isEmpty else { return nil }
        guard let models = activeCatalog?.models, !models.isEmpty else { return candidate }
        let resolved = resolveModelSelection(catalog: models, selection: candidate)
        return models.contains { $0.value == resolved.model }
            ? catalogSelection(catalog: models, model: resolved.model, overrides: resolved.params, preferredParam: nil)
            : nil
    }

    private func effectiveMode(project: Project?) -> String {
        guard let capabilities = currentCatalog(project: project)?.capabilities else { return "agent" }
        let modes = capabilities.modes
        if let declared = capabilities.defaultMode, !declared.isEmpty, modes.contains(where: { $0.id == declared }) { return declared }
        return modes.first { $0.id == "agent" }?.id ?? modes.first?.id ?? "agent"
    }

    private func loadCatalog(project: Project?, reload: Bool = false) async {
        guard !backend.isEmpty, let project else { return }
        let key = catalogKey(project: project)
        catalogError = nil
        do {
            let loaded = try await workbench.catalogs.loadCatalog(backend, profileId: profileId, projectId: project.id, reload: reload)
            guard key == catalogKey(project: project) else { return }
            catalog = loaded
            loadedKey = key
        } catch is CancellationError {
            return
        } catch {
            guard key == catalogKey(project: project) else { return }
            catalogError = error.riffetMessage
        }
    }

    // MARK: Send

    private func send(member: AgentMember, project: Project?, composer: ComposerModel) {
        let activeCatalog = currentCatalog(project: project)
        guard !creating, composer.canSend, let project, activeCatalog?.available != false else { return }
        creating = true
        error = nil
        let intent = workbench.creationNavigationIntent
        let submission = composer.submission()
        let agent = backend, profile = profileId, selected = effectiveModel(project: project)
        let mode = effectiveMode(project: project), permission = approval
        let localProject = !workbench.isRemoteProject(project)
        let memberId = member.id
        let scope = toolsScope(project: project)
        let selectedTools = tools.creation(
            capabilities: activeCatalog?.capabilities, agent: agent, projectId: project.id, scope: scope,
            servers: workbench.servers, linkedStatus: workbench.linkedStatus,
            allowAgents: true, allowLocalTools: localProject, allowServers: localProject,
            groups: effectiveToolGroups(for: member), keepSelectedServers: true
        )
        // Leave toolGroups nil when untouched so the server inherits member.toolGroups directly.
        let explicitToolGroups = hasCustomToolGroups(for: member) ? selectedTools.groups : nil
        Task {
            var prepared: PendingSessionCreation?
            do {
                let request = try workbench.store.prepareMemberCreation(
                    agentMemberId: memberId, projectId: project.id, prompt: submission.text, attachments: submission.attachments,
                    backendId: nil, backendProfileId: profile, model: selected, mode: mode,
                    approval: permission, context: [], agentId: agent, toolGroups: explicitToolGroups, extensionsOff: selectedTools.off
                )
                prepared = request
                _ = try await workbench.createPreparedSession(request, intent: intent, rememberSelection: false)
                composer.clear(sent: submission)
                composer.flushDraft()
                try? workbench.store.acknowledgePreparedCreation(id: request.id)
                if let saved = try? await workbench.host.api?.rememberMemberTarget(id: memberId, backendId: agent, profileId: profile, model: selected) {
                    workbench.store.applyTeamMember(member: saved)
                }
            } catch {
                if ((error as NSError).userInfo["KotlinException"] as? RiffetHttpException)?.creationRejectedBeforeAcceptance == true, let prepared {
                    try? workbench.store.discardPreparedCreation(id: prepared.id)
                }
                self.error = error.riffetMessage
            }
            creating = false
        }
    }
}

// MARK: Memory, rules and abilities

/// What a team member is made of, read for its page's cards and its conversations' 会话信息.
@MainActor @Observable
final class AssistantSetup {
    private(set) var memberId: String?
    private(set) var instructions: AssistantInstructions?
    private(set) var memory: AssistantMemory?
    private(set) var memoryFailed = false
    var settingsMember: AgentMember?
    var showsMemory = false
    var showsRules = false

    private func bind(_ memberId: String) {
        guard self.memberId != memberId else { return }
        self.memberId = memberId
        instructions = nil
        memory = nil
        memoryFailed = false
    }

    /// The memory is read again each time it opens: the member writes it while it works.
    func load(_ workbench: Workbench, memberId: String) async {
        bind(memberId)
        guard let api = workbench.host.api else { return }
        async let rules = try? api.memberInstructions(id: memberId)
        async let notes = try? api.memberMemory(id: memberId)
        let loadedRules = await rules
        let loadedNotes = await notes
        guard self.memberId == memberId else { return }
        if let loadedRules { instructions = loadedRules }
        if let loadedNotes { memory = loadedNotes; memoryFailed = false } else if memory == nil { memoryFailed = true }
    }

    func openMemory(memberId: String) {
        bind(memberId)
        showsMemory = true
    }

    /// The rules are read when the page opens; one that failed then is read again, and a second failure says nothing opens.
    func openRules(_ workbench: Workbench, memberId: String) async {
        bind(memberId)
        if instructions == nil { await reloadRules(workbench, memberId: memberId) }
        guard self.memberId == memberId else { return }
        if instructions != nil { showsRules = true }
        else { workbench.sessionMenuToast = .error(String(localized: "无法读取成员职责，请重试")) }
    }

    func openAbilities(_ workbench: Workbench, projectId: String?) {
        workbench.extensionsFocusProjectId = projectId
        workbench.page = .extensions
    }

    var instructionsNote: String {
        guard let instructions else { return "" }
        return instructions.custom ? String(localized: "已修改") : String(localized: "默认")
    }

    /// When it last wrote something down; nothing while it remembers nothing.
    var memoryNote: String {
        guard let memory, !memory.entries.isEmpty || !AssistantText.written(memory.profile).isEmpty || !AssistantText.written(memory.index).isEmpty else { return "" }
        return ServerTime.relative(memory.updatedAt) ?? ""
    }

    func reloadMemory(_ workbench: Workbench, memberId: String) async {
        bind(memberId)
        guard let api = workbench.host.api else { memoryFailed = memory == nil; return }
        do {
            let loaded = try await api.memberMemory(id: memberId)
            guard self.memberId == memberId else { return }
            memory = loaded
            memoryFailed = false
        } catch {
            if self.memberId == memberId { memoryFailed = memory == nil }
        }
    }

    func reloadRules(_ workbench: Workbench, memberId: String) async {
        bind(memberId)
        guard let api = workbench.host.api else { return }
        if let rules = try? await api.memberInstructions(id: memberId), self.memberId == memberId {
            instructions = rules
        }
    }

    func saveInstructions(_ workbench: Workbench, memberId: String, text: String?) async throws -> AssistantInstructions {
        guard let api = workbench.host.api else { throw URLError(.notConnectedToInternet) }
        let saved = try await api.saveMemberInstructions(id: memberId, text: text)
        if self.memberId == memberId { instructions = saved }
        return saved
    }

    func store(_ value: AssistantInstructions) { instructions = value }
}

enum AssistantText {
    /// A memory file's own words: without the title and comment Riffet seeds it with.
    static func written(_ text: String) -> String {
        var result = text.replacingOccurrences(of: "<!--[\\s\\S]*?-->", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if result.hasPrefix("# ") {
            result = result.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).dropFirst().joined(separator: "\n")
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return result
    }

    /// A topic file's front matter names it; without one its first heading does, else the file name.
    static func describe(_ entry: AssistantMemoryEntry) -> (title: String, body: String) {
        var text = entry.text
        var name = ""
        if text.hasPrefix("---\n"), let end = text.range(of: "\n---", range: text.index(text.startIndex, offsetBy: 4)..<text.endIndex) {
            let front = text[text.index(text.startIndex, offsetBy: 4)..<end.lowerBound]
            for line in front.split(separator: "\n") where line.hasPrefix("name:") {
                name = line.dropFirst(5).trimmingCharacters(in: CharacterSet.whitespaces.union(CharacterSet(charactersIn: "\"'")))
            }
            text = String(text[end.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        var heading = ""
        if text.hasPrefix("# ") {
            let parts = text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
            heading = parts[0].dropFirst(2).trimmingCharacters(in: .whitespaces)
            text = parts.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let file = entry.name.hasSuffix(".md") ? String(entry.name.dropLast(3)) : entry.name
        return (name.isEmpty ? (heading.isEmpty ? file : heading) : name, text)
    }
}

extension View {
    /// The sheets 记忆 and 规则 open; attached outside anything that closes on navigation.
    func assistantSetupSheets(_ setup: AssistantSetup, workbench: Workbench) -> some View {
        modifier(AssistantSetupSheets(setup: setup, workbench: workbench))
    }
}

private struct AssistantSetupSheets: ViewModifier {
    @Bindable var setup: AssistantSetup
    let workbench: Workbench

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: Binding(get: { setup.settingsMember != nil }, set: { if !$0 { setup.settingsMember = nil } })) {
                if let member = setup.settingsMember {
                    MemberSettingsSheet(workbench: workbench, member: member)
                }
            }
            .sheet(isPresented: $setup.showsMemory) { AssistantMemorySheet(setup: setup, workbench: workbench) }
            .sheet(isPresented: $setup.showsRules) {
                if let memberId = setup.memberId, let instructions = setup.instructions {
                    AssistantRulesSheet(workbench: workbench, setup: setup, memberId: memberId, value: instructions) {
                        setup.store($0)
                    }
                }
            }
    }
}

private struct MemberSettingsSheet: View {
    let workbench: Workbench
    let member: AgentMember
    @State private var setup = AssistantSetup()
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        SheetScaffold(Text("成员设置"), detail: Text(member.name), width: .confirm,
                      primary: SheetAction("完成") { dismiss() }, cancelTitle: nil) {
            VStack(spacing: Space.md) {
                SettingsRow(String(localized: "职责"), detail: setup.instructionsNote) {
                    Button("编辑") { Task { await setup.openRules(workbench, memberId: member.id) } }
                }
                SettingsRow(String(localized: "记忆"), detail: setup.memoryNote) {
                    Button("查看") { setup.openMemory(memberId: member.id) }
                }
                SettingsRow("能力") {
                    Button("Skill · MCP") {
                        dismiss()
                        setup.openAbilities(workbench, projectId: member.projectId)
                    }
                }
                PanelRule()
                if WebHandoff.isAvailable(workbench) {
                    SettingsRow("成员分享包") {
                        WebHandoffButton(page: .member(id: member.id), workbench: workbench)
                    }
                }
                SettingsRow("团队") {
                    Button("设置") {
                        dismiss()
                        SidebarFooterSupport.openSettings(openSettings, on: .assistant)
                    }
                }
            }
            .buttonStyle(SolidButtonStyle(kind: .secondary))
        }
        .task { await setup.load(workbench, memberId: member.id) }
        .sheet(isPresented: $setup.showsMemory) { AssistantMemorySheet(setup: setup, workbench: workbench) }
        .sheet(isPresented: $setup.showsRules) {
            if let instructions = setup.instructions {
                AssistantRulesSheet(workbench: workbench, setup: setup, memberId: member.id, value: instructions) {
                    setup.store($0)
                }
            }
        }
    }
}

/// What the member remembers, read-only: its profile of the owner, then one row per thing it wrote down.
private struct AssistantMemorySheet: View {
    let setup: AssistantSetup
    let workbench: Workbench
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var expanded: String?

    var body: some View {
        SheetScaffold("记忆", scrolls: false, primary: SheetAction("关闭") { dismiss() }, cancelTitle: nil) {
            content
                .frame(height: 380)
        }
        .task {
            if let memberId = setup.memberId {
                await setup.reloadMemory(workbench, memberId: memberId)
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if let memory = setup.memory {
            let profile = AssistantText.written(memory.profile)
            let entries = memory.entries.map { ($0, AssistantText.describe($0)) }
            let index = entries.isEmpty ? AssistantText.written(memory.index) : ""
            if profile.isEmpty, entries.isEmpty, index.isEmpty {
                placeholder(String(localized: "还没有记忆"))
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: Space.xl) {
                        if !profile.isEmpty {
                            section(String(localized: "关于你")) { MarkdownView(source: profile) }
                        }
                        if !entries.isEmpty || !index.isEmpty {
                            section(String(localized: "记下的事")) {
                                if !index.isEmpty { MarkdownView(source: index) }
                                ForEach(entries, id: \.0.name) { entry, shown in row(entry, title: shown.title, body: shown.body) }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        } else if setup.memoryFailed {
            placeholder(String(localized: "无法读取记忆"))
        } else {
            Spinner(size: .small).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func placeholder(_ text: String) -> some View {
        Text(text).font(RiffetFont.label).foregroundStyle(palette.fg3).frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func section<Body: View>(_ title: String, @ViewBuilder _ body: () -> Body) -> some View {
        VStack(alignment: .leading, spacing: Space.xs) {
            Text(title).font(RiffetFont.text(RiffetTextSize.xs, weight: .medium)).foregroundStyle(palette.fg3).padding(.horizontal, Space.sm)
            body().padding(.horizontal, Space.sm)
        }
    }

    private func row(_ entry: AssistantMemoryEntry, title: String, body: String) -> some View {
        let open = expanded == entry.name
        return VStack(alignment: .leading, spacing: 0) {
            Button { expanded = open ? nil : entry.name } label: {
                HStack(spacing: Space.sm) {
                    Image(icon: "chevron.right")
                        .font(RiffetFont.text(RiffetTextSize.x2xs, weight: .medium))
                        .foregroundStyle(palette.fg4)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .frame(width: 12)
                    Text(title).font(RiffetFont.label).foregroundStyle(palette.fg).lineLimit(1)
                    Spacer(minLength: Space.sm)
                    if let time = ServerTime.relative(entry.modifiedAt) {
                        Text(time).font(RiffetFont.text(RiffetTextSize.x2xs)).foregroundStyle(palette.fg4)
                    }
                }
                .frame(height: 28)
                .contentShape(Rectangle())
            }
            .buttonStyle(HoverRowStyle(radius: Radius.control))
            .accessibilityAddTraits(open ? .isSelected : [])
            if open {
                MarkdownView(source: body).padding(.leading, Space.xl).padding(.vertical, Space.xs)
            }
        }
    }
}

/// The member's AGENTS.md: saved for the next launch; a changed one can be put back to Riffet's own.
private struct AssistantRulesSheet: View {
    let workbench: Workbench
    let setup: AssistantSetup
    let memberId: String
    let value: AssistantInstructions
    let saved: (AssistantInstructions) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var text = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        SheetScaffold(
            "职责",
            width: .content,
            scrolls: false,
            primary: SheetAction("保存", isEnabled: !busy && text != value.text) { save(text) },
            content: {
                VStack(alignment: .leading, spacing: Space.md) {
                    TextEditor(text: $text)
                        .font(RiffetFont.code)
                        .disabled(busy)
                        .riffetEditor(minHeight: 340)
                        .frame(height: 340)
                        .accessibilityLabel("AGENTS.md")
                    SettingsErrorText(message: error)
                }
            },
            leading: {
                if value.custom {
                    Button("恢复默认") { save(nil) }.buttonStyle(SolidButtonStyle(kind: .secondary)).disabled(busy)
                }
            }
        )
        .onAppear { text = value.text }
    }

    private func save(_ next: String?) {
        busy = true
        error = nil
        Task {
            do {
                saved(try await setup.saveInstructions(workbench, memberId: memberId, text: next))
                dismiss()
            } catch {
                self.error = error.riffetMessage
            }
            busy = false
        }
    }
}
