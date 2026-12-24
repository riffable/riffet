import SwiftUI
import RiffetKit

/// One editor and draft for task and quick-chat tabs. Target-specific choices stay independent.
struct HomeView: View {
    @Bindable var workbench: Workbench
    let serverId: String
    let draftKey: String
    @State private var remoteError: OperationFailure?
    private var targetSettings: AppSettings? { serverId.isEmpty ? workbench.settings : workbench.catalogs.settings(on: serverId) }
    private var targetBackends: [NativeBackendCatalogEntry] { serverId.isEmpty ? workbench.backends : workbench.catalogs.agents(on: serverId) }
    private var targetAPI: RiffetApi? { workbench.host.api?.forServer(serverId: serverId) }
    private var available: Bool {
        workbench.homeServerId == serverId && workbench.isObjectServerAvailable(project?.id)
    }
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(AppModel.self) private var app
    private var composer: ComposerModel { workbench.pageModels.composers.model(for: draftKey) }
    /// The wire id of the Agent a new task starts on; empty until the defaults are applied.
    @State private var taskBackend = ""
    @State private var taskProfileId: String?
    @State private var taskModel: String?
    @State private var chatModel: String?
    @State private var approval: String?
    @State private var mode: String?
    @State private var tools = ToolsPickerModel()
    @State private var catalog: NativeBackendCatalogEntry?
    @State private var loadedCatalogKey: String?
    @State private var catalogError: OperationFailure?
    @State private var catalogLoading = false
    /// Catalogs for the agent's other providers, keyed by profile id: the model menu lists
    /// providers beside their models, and a switch can seed the composer without a blank frame.
    @State private var otherCatalogs: [String: NativeBackendCatalogEntry] = [:]
    @State private var otherCatalogIssues: [String: String] = [:]
    /// The context (agent, project, backend revision) each of [otherCatalogs] was read for. An entry
    /// read for another one still lists in the menu but is not taken as the composer's catalog.
    @State private var otherCatalogContexts: [String: String] = [:]
    /// Cached catalogs for other installed agents shown in the three-column new-session menu.
    @State private var agentCatalogs: [String: NativeBackendCatalogEntry] = [:]
    @State private var agentCatalogIssues: [String: String] = [:]
    @State private var slash: NativeSlashCatalog?
    /// The context [slash] was read for: a reconnect keeps the menu, another agent or project drops it.
    @State private var slashContextKey: String?
    private var creating: Bool {
        get { workbench.creatingHomeSession }
        nonmutating set { workbench.creatingHomeSession = newValue }
    }
    @State private var pendingCreation: PendingSessionCreation?
    @State private var creationError: FailureDisplay?
    private var pendingKey: String { "riffet.creation|\(draftKey)" }
    private var projectless: Bool { serverId.isEmpty && !quickChat && project == nil && workbench.supportsProjectlessTasks }
    @State private var error: OperationFailure?
    @State private var failureDetail: String?
    @State private var defaultsApplied = false
    @State private var attempting = false
    /// The warm CLI held for this page's choice (`PrewarmWatcher`).
    @State private var prewarm = PrewarmLease()

    private var quickChat: Bool { workbench.homeIsQuickChat }
    /// Where this page's linked servers are remembered; quick chat offers none.
    private var pickScope: String? {
        if quickChat { return nil }
        if projectless || project?.isTaskWorkspace == true { return ToolsPickerModel.projectlessScope }
        return project?.id
    }
    private var toolsScope: String { "\(backend)|\(resolvedProfileId ?? "")|\(project?.id ?? "")" }
    private var taskProject: Project? { workbench.project(workbench.homeTaskProjectId) }
    private var project: Project? { quickChat ? workbench.quickChatProject : taskProject }
    private var backend: String { quickChat ? AgentDirectory.quickChat : taskBackend }
    private var profileId: String? {
        get { quickChat ? nil : taskProfileId }
        nonmutating set { taskProfileId = newValue }
    }
    private var model: String? {
        get { quickChat ? chatModel : taskModel }
        nonmutating set {
            if quickChat { chatModel = newValue } else { taskModel = newValue }
        }
    }
    private var legacyTaskDraftKey: String {
        "home.\(taskProject?.id ?? "").\(builtinBackend(taskBackend)?.name ?? taskBackend).\(taskProfileId ?? "default")"
    }

    private var catalogContextKey: String { catalogContextKey(project) }
    private func catalogContextKey(_ project: Project?) -> String { "\(backend)|\(profileId ?? "")|\(project?.id ?? "")" }
    /// The connection revision already moves when the stream becomes live, so the open
    /// conversation's reconnects do not reload the home page's catalog.
    private var catalogKey: String { catalogKey(project) }
    private func catalogKey(_ project: Project?) -> String {
        "\(catalogContextKey(project))|\(workbench.backendRevision)|\(workbench.catalogs.connectionRevision)"
    }
    /// This context's catalog already in memory: the page's own last answer or the workbench cache.
    /// Read in `body`, so a project switch shows it in the same frame, not after `seedCatalog`.
    private var cachedCatalog: NativeBackendCatalogEntry? {
        workbench.pageModels.homeCatalog(catalogKey) ?? workbench.catalogs.cached(backend, profileId: profileId, projectId: project?.id)
    }
    /// The catalog belongs to the agent, provider and project on screen. With nothing cached for a
    /// switch the previous one stays, its controls disabled, until the new one lands: the
    /// composer's chips and the line under it do not blink out and back.
    private var catalogCurrent: Bool { loadedCatalogKey == catalogContextKey || cachedCatalog != nil }
    /// This context's catalog; what is sent and offered is read from this one.
    private var currentCatalog: NativeBackendCatalogEntry? { loadedCatalogKey == catalogContextKey ? catalog : cachedCatalog }
    /// What the controls draw: this context's catalog, else the previous one standing in.
    private var shownCatalog: NativeBackendCatalogEntry? { currentCatalog ?? catalog }
    /// The profiles of the agent being started: the backend list answers before any catalog does.
    private var providerProfiles: [NativeBackendProfile] {
        guard !quickChat else { return [] }
        let listed = targetBackends.first { $0.agent == backend }?.profiles ?? []
        return listed.isEmpty ? (currentCatalog?.profiles ?? []) : listed
    }
    /// The profile a nil choice resolves to, so the menu's "current" matches the loaded catalog.
    private var resolvedProfileId: String? {
        profileId ?? providerProfiles.first { $0.isDefault?.boolValue == true }?.id ?? providerProfiles.first?.id
    }
    private var otherCatalogContext: String { "\(backend)|\(project?.id ?? "")|\(workbench.backendRevision)" }
    private var profileCatalogsKey: String {
        // The active profile is part of the key: switching it makes the previous one a provider
        // whose models this menu still has to know.
        "\(backend)|\(project?.id ?? "")|\(resolvedProfileId ?? "")|\(providerProfiles.map(\.id).joined(separator: ","))|\(workbench.backendRevision)|\(workbench.catalogs.connectionRevision)"
    }
    /// Installed Agents offered in the three-column new-session menu (hides missing CLIs).
    private var installedBackends: [NativeBackendCatalogEntry] {
        targetBackends.filter(\.isInstalledPickable)
    }

    private func agentCatalogKey(_ agentId: String, profileId: String?) -> String {
        "\(agentId)\u{0000}\(profileId ?? "")"
    }

    /// Three-column data (`Agent | 提供商 | 模型`) for the unified new-session model picker.
    private var agentModelGroups: [AgentModelsGroup] {
        guard !quickChat else { return [] }
        return installedBackends.map { entry in
            let hasDeclaredProfiles = !entry.profiles.isEmpty
            let profiles: [NativeBackendProfile] = hasDeclaredProfiles
                ? entry.profiles
                : [NativeBackendProfile(
                    id: "default",
                    backendId: entry.backendId,
                    name: entry.label,
                    description: nil,
                    isDefault: KotlinBoolean(bool: true),
                    agentId: entry.agentId
                )]
            let savedDefaults = targetSettings?.defaultsFor(agent: entry.agent)
            let defaultProfileId = entry.profiles.first { $0.isDefault?.boolValue == true }?.id ?? profiles.first?.id
            let preferredProviderId = nonEmpty(savedDefaults?.profileId) ?? defaultProfileId
            let providerItems: [ProviderModels] = profiles.map { profile in
                let realProfileId: String? = hasDeclaredProfiles ? profile.id : nil
                let isCurrentProvider = entry.agent == backend && (realProfileId == resolvedProfileId || (!hasDeclaredProfiles && resolvedProfileId == nil))
                let remembered = savedDefaults?.profileModels?[profile.id]
                    ?? (profile.id == preferredProviderId ? savedDefaults?.model : nil)
                if isCurrentProvider {
                    let available = currentCatalog?.available ?? entry.available
                    let issue = !available
                        ? String(localized: "\(entry.label) 不可用")
                        : catalogError?.message
                    return ProviderModels(
                        profile: profile,
                        models: available ? currentCatalog?.models : [],
                        issue: issue,
                        available: available,
                        agentId: entry.agent,
                        agentLabel: entry.label,
                        rememberedModel: remembered
                    )
                }
                if entry.agent == backend {
                    let cached = otherCatalogs[profile.id]
                        ?? workbench.catalogs.cached(entry.agent, profileId: realProfileId, projectId: project?.id)
                    let available = cached?.available ?? true
                    let issue = !available
                        ? String(localized: "\(entry.label) 不可用")
                        : otherCatalogIssues[profile.id]
                    return ProviderModels(
                        profile: profile,
                        models: available ? cached?.models : [],
                        issue: issue,
                        available: available,
                        agentId: entry.agent,
                        agentLabel: entry.label,
                        rememberedModel: remembered
                    )
                }
                let key = agentCatalogKey(entry.agent, profileId: realProfileId)
                let cached = agentCatalogs[key]
                    ?? workbench.catalogs.cached(entry.agent, profileId: realProfileId, projectId: project?.id)
                let isDefault = profile.id == defaultProfileId
                let available = (!isDefault || entry.available) && (cached?.available ?? true)
                let issue = !available
                    ? String(localized: "\(entry.label) 不可用")
                    : agentCatalogIssues[key]
                return ProviderModels(
                    profile: profile,
                    models: available ? cached?.models : [],
                    issue: issue,
                    available: available,
                    agentId: entry.agent,
                    agentLabel: entry.label,
                    rememberedModel: remembered
                )
            }
            return AgentModelsGroup(
                agentId: entry.agent,
                label: entry.label,
                providers: providerItems,
                preferredProviderId: preferredProviderId
            )
        }
    }

    var body: some View {
        let project = self.project
        let currentCatalogKey = "\(catalogKey(project))|\(available)"
        page(project)
            .background { PrewarmWatcher(lease: prewarm, api: targetAPI, request: available ? prewarmRequest(project) : nil) }
            .onAppear {
                applyDefaults()
                seedCatalog()
                composer.migrateDrafts(from: serverId.isEmpty ? [legacyTaskDraftKey, "quick-chat"] : [legacyTaskDraftKey])
                applyPrefill()
                restorePendingCreation()
            }
            .task(id: "\(serverId)|\(available)|\(workbench.backendRevision)|\(workbench.catalogs.connectionRevision)") {
                if available && !serverId.isEmpty { await loadRemote(recheck: true) }
            }
            .onChange(of: pickScope, initial: true) { _, scope in tools.useScope(scope) }
            .onChange(of: targetSettings) { previous, _ in
                let hadDefaults = defaultsApplied
                applyDefaults(previous: previous)
                if !hadDefaults { composer.migrateDrafts(from: [legacyTaskDraftKey]) }
            }
            .onChange(of: targetBackends.map(\.agent)) { _, _ in
                guard !defaultsApplied else { return }
                applyDefaults()
                if defaultsApplied { composer.migrateDrafts(from: [legacyTaskDraftKey]) }
            }
            .task(id: currentCatalogKey) {
                guard !Task.isCancelled else { return }
                // Keep the same context usable while reconnecting. Another profile's catalog stays
                // only as a disabled placeholder (`catalogCurrent`) until this one's lands.
                guard available else {
                    catalogError = nil
                    catalogLoading = false
                    return
                }
                if loadedCatalogKey != catalogContextKey { seedCatalog() }
                await loadCatalog(reload: false)
            }
            .task(id: "\(profileCatalogsKey)|\(available)") {
                if available { await loadProfileCatalogs() }
            }
            .task(id: currentCatalogKey) {
                guard !Task.isCancelled else { return }
                let request = RequestContext { catalogKey }
                let context = catalogContextKey
                // The menu read for this context stays while it is read again.
                if slashContextKey != context, slash != nil { slash = nil }
                guard available, !quickChat, !backend.isEmpty else { return }
                let loaded = await workbench.catalogs.slashCatalog(agent: backend, profileId: profileId, projectId: project?.id)
                guard request.isCurrent else { return }
                if loaded !== slash { slash = loaded }
                slashContextKey = context
            }
            .noticeSheet("错误详情", message: $failureDetail)
            .onDisappear { composer.flushDraft() }
            .onChange(of: project?.id) { _, _ in
                composer.cancelUploads()
                agentCatalogs = [:]
                agentCatalogIssues = [:]
            }
            .onChange(of: workbench.backendRevision) { _, _ in
                agentCatalogs = [:]
                agentCatalogIssues = [:]
            }
            .onChange(of: workbench.quickChatPrefillToken) { _, _ in applyPrefill() }
            // The notice belongs to the shared draft: once that draft is cleared it says nothing about the next one.
            .onChange(of: composer.text.isEmpty) { _, empty in if empty { workbench.sharedSkipped = 0 } }
            .onChange(of: creating) { _, busy in if !busy && pendingCreation == nil { restorePendingCreation() } }
            .onChange(of: quickChat) { _, _ in error = nil; catalogError = nil }
            .sheet(isPresented: $attempting) {
                if let project {
                    AttemptsSheet(workbench: workbench, projectId: project.id, initial: LaunchChoice(agent: backend, profileId: profileId, model: nonEmpty(model)))
                }
            }
    }

    private var directoryPicker: some View {
        HomeDirectoryPicker(workbench: workbench, serverId: serverId, taskProject: taskProject,
                            setup: setupIncomplete, available: available, error: $error)
    }

    /// The pickers, the composer and what it is waiting for.
    /// While a server, an Agent or a project is missing, the setup card stands where the composer will be.
    private var setup: SetupProgress { SetupProgress(model: app, workbench: workbench) }
    private var setupIncomplete: Bool { !quickChat && serverId.isEmpty && !setup.complete }

    @ViewBuilder
    private func composerSection(_ project: Project?) -> some View {
        if setupIncomplete {
            if !workbench.serverOptions.isEmpty { directoryPicker }
            SetupCard(workbench: workbench, progress: setup).transition(.opacity)
        } else {
            composerBlock(project).transition(.opacity)
        }
    }

    private func composerBlock(_ project: Project?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Space.xxs) {
                if !quickChat { directoryPicker }
                Spacer(minLength: 0)
            }
            .opacity(quickChat ? 0 : 1)
            .allowsHitTesting(!quickChat)
            .accessibilityHidden(quickChat)
            .padding(.leading, -Space.sm)
            .padding(.bottom, Space.sm)

            ComposerView(
                model: composer,
                placeholder: quickChat ? String(localized: "发送消息…") : String(localized: "描述任务，@ 引用文件，/ 使用命令或 Skill"),
                working: false,
                sendState: nil,
                minLines: 3,
                features: features(project),
                sendEnabled: canCreate,
                serverUnavailableReason: workbench.serverUnavailableReason(project?.id),
                busy: creating,
                onSend: { _ in create() },
                onStop: nil,
                upload: { file in
                    guard available, project != nil || projectless else { throw LocalPairing.Failure(message: String(localized: "先选择项目")) }
                    return try await workbench.upload(file, projectId: project?.id, quickChat: quickChat)
                }
            ) {
                if !quickChat {
                    // Unified Agent + Provider + Model entry at the start of the toolbar (DECISIONS 2026-11-16).
                    ModelControls(
                        catalog: shownCatalog?.models ?? [],
                        selection: effectiveModel,
                        usage: {
                            guard !quickChat, let api = workbench.accountUsageAPI else { return nil }
                            let next = try? await api.agentUsage(agentId: backend, projectId: self.project?.id, profileId: resolvedProfileId, sessionId: nil, global: projectless)
                            return workbench.accountUsageAPI === api ? next : nil
                        },
                        usageDetailsWorkbench: workbench.isRemoteProject(project) ? nil : workbench,
                        usageRevision: workbench.backendRevision,
                        usageAvailable: workbench.isObjectServerAvailable(project?.id),
                        loading: catalogLoading,
                        agents: agentModelGroups,
                        memberWorkbench: workbench,
                        activeAgentId: backend,
                        activeProviderId: resolvedProfileId ?? "default",
                        leadingAgentId: backend,
                        fallbackLabel: shownCatalog?.label ?? (backend.isEmpty ? nil : backendLabel(backend)),
                        chooseAgentModel: { targetAgent, targetProfile, value in
                            chooseAgentModel(targetAgent, profileId: targetProfile, model: value)
                        },
                        selectAgentProvider: { targetAgent, targetProfile in
                            selectAgentProvider(targetAgent, profileId: targetProfile)
                        },
                        previewAgentProvider: { targetAgent, targetProfile in
                            Task { await loadAgentCatalog(targetAgent, profileId: targetProfile, reload: false) }
                        },
                        retryAgentProvider: { targetAgent, targetProfile in
                            Task { await loadAgentCatalog(targetAgent, profileId: targetProfile, reload: true) }
                        },
                        scope: "\(project.map { workbench.serverOf($0.id) } ?? "")|\(backend)|\(resolvedProfileId ?? "")|\(project?.id ?? "")|\(workbench.catalogs.connectionRevision)",
                        usageStoreKey: "\(workbench.baseURL.absoluteString)|\(project.map { workbench.serverOf($0.id) } ?? "")|\(backend)|\(resolvedProfileId ?? "")|\(project?.id ?? "")",
                        remembered: targetSettings?.defaultsFor(agent: backend)?.profileModels ?? [:],
                        refresh: { await loadCatalog(reload: true, quietly: true); await loadProfileCatalogs() },
                        onOpen: { await refreshAgentMenuOnOpen() },
                        popupEdge: .below,
                        popupAlignment: .leading
                    ) { value in
                        chooseModel(value, inProvider: resolvedProfileId)
                    }
                    if let catalog = shownCatalog {
                        if catalog.capabilities.supportsPermissionSelection, !catalog.capabilities.permissions.isEmpty {
                            let modes = catalog.capabilities.supportsModeSelection ? catalog.capabilities.modes : []
                            let defaultApproval = catalog.capabilities.defaultPermission.flatMap { id in catalog.capabilities.permissions.first { $0.id == id }?.id }
                                ?? catalog.capabilities.permissions.first?.id ?? ""
                            OptionMenu(
                                title: String(localized: "权限模式"), options: catalog.capabilities.permissions,
                                selection: approval ?? defaultApproval,
                                modes: modes, modeSelection: effectiveMode, chooseMode: { mode = $0 }
                            ) { next in
                                approval = next
                                guard !quickChat, !workbench.isRemoteProject(project) else { return }
                                let selectedBackend = backend
                                Task { await workbench.rememberDefaults(agent: selectedBackend, approval: next) }
                            }
                                .equatable()
                                .disabled(!catalogCurrent)
                        }
                        let local = !workbench.isRemoteProject(project)
                        ToolsPicker(
                            model: tools, api: workbench.host.api, capabilities: catalog.capabilities, agent: backend, profileId: resolvedProfileId, projectId: project?.id,
                            servers: workbench.servers, linkedStatus: workbench.linkedStatus,
                            allowAgents: true, allowLocalTools: local, allowServers: local,
                            groups: tools.groups, off: tools.offItems(scope: toolsScope),
                            setGroups: { tools.setGroups($0) }, setOff: { tools.setOff($0, scope: toolsScope) }
                        )
                    }
                }
            } trailing: {
                if quickChat {
                    if let catalog = shownCatalog, catalog.capabilities.supportsModelSelection {
                        ModelControls(
                            catalog: catalog.models,
                            selection: effectiveModel,
                            loading: catalogLoading,
                            scope: "\(backend)|\(project?.id ?? "")|\(workbench.catalogs.connectionRevision)",
                            refresh: { await loadCatalog(reload: true, quietly: true) },
                            popupEdge: .below,
                            popupAlignment: .trailing
                        ) { value in
                            chooseModel(value, inProvider: nil)
                        }
                        .disabled(!catalogCurrent)
                    } else if catalogLoading, shownCatalog == nil {
                        ModelControls(catalog: [], selection: effectiveModel, loading: true, popupEdge: .below, popupAlignment: .trailing) { _ in }
                    }
                }
            }

            if workbench.sharedSkipped > 0 {
                NoticeBar(tone: .warning, symbol: "exclamationmark.triangle", text: String(localized: "有 \(workbench.sharedSkipped) 项未能读取")) {}
                    .padding(.top, Space.sm)
            }
            if available || pendingCreation != nil || creationError != nil {
                status
                    .font(RiffetFont.caption)
                    .padding(.top, Space.sm)
            }
        }
    }

    /// The heading, the composer, what follows it.
    private func page(_ project: Project?) -> some View {
        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                heading
                composerSection(project)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .animation(reduceMotion ? nil : Motion.expressive, value: setupIncomplete)
                    // The composer's menu opens below it, over the quick actions that follow.
                    .zIndex(1)
                tail(project)
            }
            .frame(maxWidth: 720)
            .padding(.horizontal, Column.gutter)
            .padding(.top, 64)
            .padding(.bottom, Space.xxl)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
    }

    /// The mark and greeting.
    private var heading: some View {
        VStack(spacing: Space.lg) {
            LiveBrandMark(front: palette.fg, back: palette.fg4)
                .frame(width: 52, height: 52)
            Text(taskProject.map { "要在 \($0.name) 做什么？" } ?? "要做点什么？")
                .font(.riffet(size: S(22), weight: .semibold))
                .foregroundStyle(palette.fg)
                .frame(minHeight: S(27))
                .multilineTextAlignment(.center)
                .opacity(setupIncomplete ? 0 : 1)
        }
        .frame(maxWidth: .infinity)
        .opacity(quickChat ? 0 : 1)
        .accessibilityHidden(quickChat)
        .padding(.bottom, Space.xl)
    }

    /// What follows the composer: quick actions and attempts, or a quick chat's history.
    private func tail(_ project: Project?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if !setupIncomplete {
                if quickChat {
                    QuickChatHistory(workbench: workbench)
                } else {
                    quickActions(project).padding(.top, Space.xxl)
                    if let project {
                        AttemptsHistorySection(workbench: workbench, projectId: project.id)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// What to warm up for the current choice; nil when the backend does not warm up.
    private func prewarmRequest(_ project: Project?) -> PrewarmWatcher.Request? {
        guard !quickChat, let project, currentCatalog?.capabilities.supportsPrewarm?.boolValue == true else { return nil }
        return PrewarmWatcher.Request(projectId: project.id, backend: backend, profileId: profileId, model: effectiveModel, mode: effectiveMode, approval: approval)
    }

    private func features(_ project: Project?) -> ComposerFeatures {
        ComposerFeatures(
            slash: quickChat ? nil : slash,
            unknownCommandHint: String(localized: "发送给 \(currentCatalog?.label ?? backendLabel(backend))"),
            searchFiles: (quickChat || !available ? nil : project).map { project in { query in (try? await workbench.host.api?.find(projectId: project.id, query: query)) ?? [] } },
            references: quickChat ? [] : workbench.references(for: project?.id),
            addReference: { workbench.addReference(path: $0) },
            removeReference: { workbench.removeReference($0) },
            sessionCandidates: currentCatalog?.capabilities.supportsSessionReferences == true ? workbench.referenceSessions(for: project?.id) : [],
            sessionProjects: workbench.list.projects,
            projectId: project?.id,
            addSessionReference: currentCatalog?.capabilities.supportsSessionReferences == true ? { workbench.addSessionReference($0) } : nil,
            openSessionReference: { workbench.open(sessionId: $0) },
            enterSends: workbench.settings?.composerEnterBehavior != "newline",
            menuBelow: true
        )
    }

    @ViewBuilder
    private var status: some View {
        if let pendingCreation, !creating {
            let name = pendingCreation.body.projectId.flatMap(workbench.project)?.name ?? String(localized: "未关联项目")
            HStack {
                Text("上次创建尚未确认 · \(name)").lineLimit(1)
                if let prompt = pendingCreation.body.initialMessage?.text {
                    Text(prompt).foregroundStyle(palette.fg3).lineLimit(1)
                }
                Button("重试") { create(retry: true) }.buttonStyle(ChipButtonStyle())
                    .disabled(!available)
                Button("放弃重试") { discardRetry(pendingCreation) }.buttonStyle(ChipButtonStyle())
            }
            if let error { failureNotice(error) }
        } else if let failure = creationError {
            VStack(alignment: .leading, spacing: Space.xs) {
                NoticeBar(tone: .danger, symbol: "exclamationmark.circle", text: failure.message) { EmptyView() }
                if let detail = failure.detail {
                    let label = String(localized: "查看原始错误")
                    DisclosureGroup(failure.code.map { label + " · " + $0 } ?? label) {
                        Text(detail).textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .foregroundStyle(palette.fg3)
                } else if let code = failure.code {
                    Text(code).foregroundStyle(palette.fg3).textSelection(.enabled)
                }
            }
        } else if let error {
            failureNotice(error)
        } else if let remoteError {
            failureNotice(remoteError) { await loadRemote(recheck: true) }
        } else if let catalogError {
            failureNotice(catalogError) { await loadCatalog(reload: true) }
        } else if let catalog = currentCatalog, !catalog.available {
            failureNotice(OperationFailure(String(localized: "\(catalog.label) 当前不可用"), diagnostic: catalog.reason)) {
                await loadCatalog(reload: true)
            }
        } else if let catalog = currentCatalog, catalog.capabilities.supportsModelSelection, catalog.models.isEmpty, !catalogLoading {
            failureNotice(OperationFailure(String(localized: "没有可用模型"))) { await loadCatalog(reload: true) }
        }
    }

    private func failureNotice(_ failure: OperationFailure, retry: (() async -> Void)? = nil) -> some View {
        NoticeBar(tone: .danger, symbol: "exclamationmark.circle", text: failure.message) {
            if let detail = failure.detail {
                Button("查看详情") { failureDetail = detail }.buttonStyle(ChipButtonStyle())
            }
            if let retry {
                Button("重试") { Task { await retry() } }.buttonStyle(ChipButtonStyle())
                    .disabled(!available || catalogLoading)
            }
        }
    }

    @ViewBuilder
    private func quickActions(_ project: Project?) -> some View {
        if project != nil {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 260), spacing: Space.sm)], spacing: Space.sm) {
                QuickAction(symbol: "terminal", title: String(localized: "Shell 终端"), detail: "") { Task { await openShell() } }
                QuickAction(symbol: "square.split.2x1", title: String(localized: "并行尝试"), detail: String(localized: "各自在独立 Worktree")) { attempting = true }
                    .disabled(creating || project?.isTaskWorkspace == true)
                if serverId.isEmpty {
                    QuickAction(symbol: "arrow.down.circle", title: String(localized: "继续终端会话"), detail: "") {
                        workbench.sidebar.importRequested = .init(projectId: project?.id)
                    }
                }
            }
            .disabled(!available || creating)
        }
    }

    private func applyDefaults(previous: AppSettings? = nil) {
        guard let settings = targetSettings else { return }
        if !serverId.isEmpty {
            guard !defaultsApplied, !installedBackends.isEmpty else { return }
            let saved = workbench.pageModels.remoteHome.get(serverId: serverId)
            let initial = HomeServersKt.initialRemoteHomeChoice(backends: installedBackends, settings: settings)
            guard let choice = saved.flatMap({ choice in installedBackends.contains { $0.agent == choice.agent && $0.available } ? choice : nil }) ?? initial else { return }
            select(choice.agent)
            if let id = choice.profileId, providerProfiles.contains(where: { $0.id == id }), id != taskProfileId {
                taskProfileId = id
                taskModel = settings.defaultsFor(agent: choice.agent)?.profileModels?[id]
            }
            defaultsApplied = true
            return
        }
        let saved = settings.defaultAgent.flatMap { $0 == AgentDirectory.quickChat ? nil : $0 }
        let installed = installedBackends
        let resolvedSaved = saved.flatMap { id in installed.isEmpty || installed.contains(where: { $0.agent == id }) ? id : nil }
        let defaultBackend = resolvedSaved
            ?? installed.first(where: \.available)?.agent
            ?? installed.first?.agent
            ?? (serverId.isEmpty ? workbench.defaultBackend?.agent : nil)
            ?? ""
        if !defaultsApplied {
            // The Agents are still being read: wait for them rather than start on a guess.
            guard !defaultBackend.isEmpty else { return }
            select(defaultBackend)
            defaultsApplied = true
            return
        }
        guard let previous else { return }
        if defaultBackend != (previous.defaultAgent ?? ""), taskBackend == (previous.defaultAgent ?? "") {
            select(defaultBackend)
            return
        }
        let defaults = settings.defaultsFor(agent: taskBackend)
        let oldDefaults = previous.defaultsFor(agent: taskBackend)
        let nextProfile = nonEmpty(defaults?.profileId)
        if nextProfile != nonEmpty(oldDefaults?.profileId), taskProfileId == nonEmpty(oldDefaults?.profileId) {
            select(taskBackend)
            return
        }
        if defaults?.model != oldDefaults?.model, taskModel == nonEmpty(oldDefaults?.model) { taskModel = nonEmpty(defaults?.model) }
        if defaults?.approval != oldDefaults?.approval, approval == nonEmpty(oldDefaults?.approval) { approval = nonEmpty(defaults?.approval) }
        if defaults?.mode != oldDefaults?.mode, mode == nonEmpty(oldDefaults?.mode) { mode = nil }
    }

    private func select(_ id: String) {
        guard id != AgentDirectory.quickChat else { return }
        if id != taskBackend {
            otherCatalogs = [:]
            otherCatalogIssues = [:]
            otherCatalogContexts = [:]
        }
        taskBackend = id
        let defaults = targetSettings?.defaultsFor(agent: id)
        taskProfileId = nonEmpty(defaults?.profileId)
        taskModel = nonEmpty(defaults?.model)
        approval = nonEmpty(defaults?.approval)
        mode = nil
    }

    private func realProfileId(for agentId: String, profileId: String?) -> String? {
        guard let entry = targetBackends.first(where: { $0.agent == agentId }), !entry.profiles.isEmpty else { return nil }
        return profileId
    }

    private func selectAgentProvider(_ targetAgent: String, profileId targetProfile: String?) {
        let realProfile = realProfileId(for: targetAgent, profileId: targetProfile)
        if targetAgent != backend {
            select(targetAgent)
            taskProfileId = realProfile
            let key = agentCatalogKey(targetAgent, profileId: realProfile)
            if let entry = agentCatalogs[key] ?? workbench.catalogs.cached(targetAgent, profileId: realProfile, projectId: project?.id) {
                catalog = entry
                catalogError = nil
                loadedCatalogKey = catalogContextKey
            } else {
                loadedCatalogKey = nil
            }
            let defaults = targetSettings?.defaultsFor(agent: targetAgent)
            taskModel = nonEmpty(realProfile.flatMap { defaults?.profileModels?[$0] }) ?? nonEmpty(defaults?.model)
            remember(agent: targetAgent, profile: realProfile, makeDefault: true)
            return
        }
        guard realProfile != resolvedProfileId else { return }
        if let previous = resolvedProfileId, let current = currentCatalog {
            if otherCatalogs[previous] !== current { otherCatalogs[previous] = current }
            otherCatalogContexts[previous] = otherCatalogContext
        }
        profileId = realProfile
        approval = nonEmpty(targetSettings?.defaultsFor(agent: backend)?.approval)
        mode = nil
        if let realProfile, let entry = otherCatalogs[realProfile], otherCatalogContexts[realProfile] == otherCatalogContext {
            catalog = entry
            catalogError = nil
            loadedCatalogKey = catalogContextKey
        } else {
            loadedCatalogKey = nil
        }
        let remembered = realProfile.flatMap { nonEmpty(targetSettings?.defaultsFor(agent: backend)?.profileModels?[$0]) }
        model = remembered
        let selectedBackend = backend
        remember(agent: selectedBackend, profile: realProfile, model: remembered ?? "")
    }

    private func chooseAgentModel(_ targetAgent: String, profileId targetProfile: String?, model value: String) {
        guard available else { return }
        let realProfile = realProfileId(for: targetAgent, profileId: targetProfile)
        if targetAgent == backend {
            chooseModel(value, inProvider: realProfile)
            return
        }
        select(targetAgent)
        taskProfileId = realProfile
        let key = agentCatalogKey(targetAgent, profileId: realProfile)
        if let entry = agentCatalogs[key] ?? workbench.catalogs.cached(targetAgent, profileId: realProfile, projectId: project?.id) {
            catalog = entry
            catalogError = nil
            loadedCatalogKey = catalogContextKey
        } else {
            loadedCatalogKey = nil
        }
        taskModel = nonEmpty(value)
        remember(agent: targetAgent, profile: realProfile, model: value, makeDefault: true)
    }

    /// Re-probes CLI availability and lazily preloads other installed agents' catalogs when the
    /// unified three-column menu opens, so newly installed CLIs appear and cross-agent search finds models.
    private func refreshAgentMenuOnOpen() async {
        guard available else { return }
        if serverId.isEmpty { await workbench.loadBackends(recheckMissing: true) }
        else { await loadRemote(recheck: true) }
        for entry in installedBackends {
            if entry.agent == backend { continue }
            let defaultProfile = entry.profiles.first { $0.isDefault?.boolValue == true }?.id ?? entry.profiles.first?.id
            let ids: [String?] = entry.profiles.isEmpty ? [nil] : entry.profiles.map(\.id)
            for id in ids {
                if Task.isCancelled { return }
                if id == defaultProfile && !entry.available { continue }
                let key = agentCatalogKey(entry.agent, profileId: id)
                if agentCatalogs[key]?.models.isEmpty == false { continue }
                await loadAgentCatalog(entry.agent, profileId: id, reload: false)
            }
        }
    }

    private func loadAgentCatalog(_ targetAgent: String, profileId targetProfile: String?, reload: Bool) async {
        guard available else { return }
        let realProfile = realProfileId(for: targetAgent, profileId: targetProfile)
        if targetAgent == backend {
            if let realProfile, realProfile != resolvedProfileId {
                await loadProfileCatalog(realProfile, reload: reload)
            } else {
                await loadCatalog(reload: reload, quietly: true)
            }
            return
        }
        guard !Task.isCancelled else { return }
        let key = agentCatalogKey(targetAgent, profileId: realProfile)
        if reload { agentCatalogIssues[key] = nil }
        do {
            let loaded = try await workbench.catalogs.loadCatalog(targetAgent, profileId: realProfile, projectId: project?.id, reload: reload)
            guard !Task.isCancelled else { return }
            if let loaded {
                agentCatalogs[key] = loaded
                agentCatalogIssues[key] = loaded.models.isEmpty ? String(localized: "没有可用模型") : nil
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            agentCatalogIssues[key] = OperationFailure.catalog(error).message
        }
    }

    /// Shows the catalog this context last had on the first frame instead of after the read; one
    /// read before the backends last changed still stands in until the new one lands.
    private func seedCatalog() {
        guard loadedCatalogKey != catalogContextKey,
              let cached = workbench.pageModels.homeCatalog(catalogKey)
                ?? workbench.catalogs.cached(backend, profileId: profileId, projectId: project?.id) else { return }
        if catalog !== cached { catalog = cached }
        loadedCatalogKey = catalogContextKey
    }

    /// A catalog on screen, this context's or the previous one standing in, is checked again
    /// without the loading state; [quietly] keeps it off for an explicit re-read too, like the
    /// model menu's as it opens.
    private func loadCatalog(reload: Bool, quietly: Bool = false) async {
        guard !Task.isCancelled, available, !backend.isEmpty else { return }
        let key = catalogKey
        let request = RequestContext { catalogKey }
        if catalogError != nil { catalogError = nil }
        let shows = currentCatalog == nil || (reload && !quietly)
        if shows != catalogLoading { catalogLoading = shows }
        defer { if request.isCurrent, catalogLoading { catalogLoading = false } }
        do {
            let loaded = try await workbench.catalogs.loadCatalog(backend, profileId: profileId, projectId: project?.id, reload: reload)
            guard request.isCurrent else { return }
            workbench.pageModels.rememberHomeCatalog(loaded, key: key)
            if catalog !== loaded { catalog = loaded }
            loadedCatalogKey = catalogContextKey
            if let loaded, !loaded.models.isEmpty, let current = nonEmpty(model),
               !loaded.models.contains(where: { $0.value == resolveModelSelection(catalog: loaded.models, selection: current).model }) {
                model = nil
                if !quickChat && serverId.isEmpty { await workbench.rememberDefaults(agent: backend, profileId: profileId, model: "") }
            }
        } catch is CancellationError {
            return
        } catch {
            guard request.isCurrent else { return }
            catalogError = .catalog(error)
        }
    }

    /// Reads every other provider's models so the model menu can list them beside the active one.
    /// Each answer lands on its own: a slow gateway must not hold back, or blank, the others.
    /// Entries stay until their replacements land, so an open menu's lists do not blank; only a
    /// provider no longer listed goes at once (another agent's go in `select`).
    private func loadProfileCatalogs() async {
        let profiles = providerProfiles
        let listed = Set(profiles.map(\.id))
        if otherCatalogs.keys.contains(where: { !listed.contains($0) }) { otherCatalogs = otherCatalogs.filter { listed.contains($0.key) } }
        if otherCatalogIssues.keys.contains(where: { !listed.contains($0) }) { otherCatalogIssues = otherCatalogIssues.filter { listed.contains($0.key) } }
        if otherCatalogContexts.keys.contains(where: { !listed.contains($0) }) { otherCatalogContexts = otherCatalogContexts.filter { listed.contains($0.key) } }
        guard profiles.count > 1 else { return }
        for profile in profiles where profile.id != resolvedProfileId {
            await loadProfileCatalog(profile.id, reload: false)
        }
    }

    private func loadProfileCatalog(_ profile: String, reload: Bool) async {
        guard !Task.isCancelled, available else { return }
        let request = RequestContext { profileCatalogsKey }
        let context = otherCatalogContext
        // A retry shows as loading; a routine re-read keeps the issue until its answer.
        if reload, otherCatalogIssues[profile] != nil { otherCatalogIssues[profile] = nil }
        do {
            let entry = try await workbench.catalogs.loadCatalog(backend, profileId: profile, projectId: self.project?.id, reload: reload)
            guard request.isCurrent else { return }
            // No answer leaves the list showing, but no longer as this context's.
            guard let entry else { otherCatalogContexts[profile] = nil; return }
            otherCatalogs[profile] = entry
            otherCatalogContexts[profile] = context
            otherCatalogIssues[profile] = entry.models.isEmpty ? String(localized: "没有可用模型") : nil
        } catch is CancellationError {
            return
        } catch {
            guard request.isCurrent else { return }
            otherCatalogContexts[profile] = nil
            otherCatalogIssues[profile] = OperationFailure.catalog(error).message
        }
    }

    /// Picks a model, switching provider when it belongs to another profile. Provider and model
    /// are saved together, so the model is not dropped as a stale override for the old provider.
    private func chooseModel(_ value: String, inProvider provider: String?) {
        if quickChat { chatModel = value; return }
        let target = provider ?? resolvedProfileId
        if let provider, provider != resolvedProfileId {
            // The provider being left keeps its list in the menu without another read.
            if let previous = resolvedProfileId, let current = currentCatalog {
                if otherCatalogs[previous] !== current { otherCatalogs[previous] = current }
                otherCatalogContexts[previous] = otherCatalogContext
            }
            profileId = provider
            // A different provider has different capabilities; restore its permission default.
            approval = nonEmpty(targetSettings?.defaultsFor(agent: backend)?.approval)
            mode = nil
            // The provider's catalog was read for the menu, so the composer does not go blank
            // while the switch's own request answers. One read for another project or revision
            // is not taken as current: the switch's own read decides.
            if let entry = otherCatalogs[provider], otherCatalogContexts[provider] == otherCatalogContext {
                catalog = entry
                catalogError = nil
                loadedCatalogKey = catalogContextKey
            } else {
                // The previous provider's catalog stands in, disabled, until this one's lands.
                loadedCatalogKey = nil
            }
        }
        model = value
        let selectedBackend = backend
        remember(agent: selectedBackend, profile: target, model: value)
    }

    private func remember(agent: String, profile: String?, model: String? = nil, makeDefault: Bool = false) {
        if serverId.isEmpty {
            Task { await workbench.rememberDefaults(agent: agent, profileId: profile, model: model, makeDefault: makeDefault) }
        } else {
            workbench.pageModels.remoteHome.set(serverId: serverId, agentId: agent, profileId: profile)
        }
    }

    private func loadRemote(recheck: Bool = false) async {
        guard !serverId.isEmpty, available else { return }
        do {
            try await workbench.catalogs.loadPeer(serverId, reload: recheck)
            guard !Task.isCancelled, available else { return }
            remoteError = installedBackends.isEmpty ? OperationFailure(String(localized: "没有找到可用的 Agent")) : nil
            applyDefaults()
        } catch is CancellationError {
            return
        } catch {
            if !Task.isCancelled, available { remoteError = OperationFailure(error, fallback: String(localized: "无法读取 Agent 列表")) }
        }
    }

    private func openShell() async {
        guard let project else { return }
        await workbench.terminalDock.openShell(projectId: project.id, createNew: true)
    }

    private var effectiveMode: String {
        guard !quickChat, let capabilities = currentCatalog?.capabilities else { return "agent" }
        let modes = capabilities.modes
        if let mode, modes.contains(where: { $0.id == mode }) { return mode }
        if let saved = nonEmpty(targetSettings?.defaultsFor(agent: backend)?.mode), modes.contains(where: { $0.id == saved }) { return saved }
        if let declared = nonEmpty(capabilities.defaultMode), modes.contains(where: { $0.id == declared }) { return declared }
        return modes.first { $0.id == "agent" }?.id ?? modes.first?.id ?? "agent"
    }

    private var defaultModel: String? {
        if quickChat { return workbench.defaultChatModel(currentCatalog) }
        let defaults = targetSettings?.defaultsFor(agent: backend)
        let defaultProfile = providerProfiles.first { $0.isDefault?.boolValue == true }?.id ?? providerProfiles.first?.id
        let saved = (defaults?.profileId ?? defaultProfile) == resolvedProfileId ? nonEmpty(defaults?.model) : nil
        // A provider switched to starts on what was last picked there, not on its default.
        let models = currentCatalog?.models ?? []
        let remembered = resolvedProfileId.flatMap { nonEmpty(defaults?.profileModels?[$0]) }
            .flatMap { value in models.isEmpty || models.contains { $0.value == resolveModelSelection(catalog: models, selection: value).model } ? value : nil }
        return saved ?? remembered ?? workbench.recentModel(agent: backend, profileId: resolvedProfileId, serverId: serverId)
            ?? nonEmpty(currentCatalog?.defaultModel)
    }

    /// A saved model that is no longer in the loaded catalog is dropped rather than shown or sent.
    private var effectiveModel: String? {
        let candidate = nonEmpty(model) ?? defaultModel
        guard let candidate else { return nil }
        guard let models = currentCatalog?.models, !models.isEmpty else { return candidate }
        let resolved = resolveModelSelection(catalog: models, selection: candidate)
        if models.contains(where: { $0.value == resolved.model }) {
            return catalogSelection(catalog: models, model: resolved.model, overrides: resolved.params, preferredParam: nil)
        }
        if let fallback = nonEmpty(currentCatalog?.defaultModel),
           models.contains(where: { $0.value == resolveModelSelection(catalog: models, selection: fallback).model }) {
            let resolved = resolveModelSelection(catalog: models, selection: fallback)
            return catalogSelection(catalog: models, model: resolved.model, overrides: resolved.params, preferredParam: nil)
        }
        return nil
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return value
    }

    private func applyPrefill() {
        guard !workbench.quickChatPrefill.isEmpty else { return }
        let text = workbench.quickChatPrefill
        composer.replace(text: text, caret: (text as NSString).length)
        workbench.quickChatPrefill = ""
    }

    private func restorePendingCreation() {
        guard !creating else { return }
        do {
            let savedId = UserDefaults.standard.string(forKey: pendingKey)
            let saved = try savedId.flatMap { try workbench.store.pendingCreation(id: $0) }
            pendingCreation = try saved.flatMap { ($0.targetServerId ?? "") == serverId ? $0 : nil }
                ?? workbench.store.pendingCreations().first { ($0.targetServerId ?? "") == serverId }
            if let pendingCreation {
                UserDefaults.standard.set(pendingCreation.id, forKey: pendingKey)
            }
        } catch { self.error = OperationFailure(error, fallback: String(localized: "无法读取待确认的会话")) }
    }

    private func discardRetry(_ request: PendingSessionCreation) {
        guard DrawnDialog.confirm(String(localized: "放弃重试？"), message: String(localized: "已发送的任务仍会继续，当前草稿将保留。"), action: String(localized: "放弃重试"), kind: .danger) else { return }
        do {
            try workbench.store.discardPreparedCreation(id: request.id)
            UserDefaults.standard.removeObject(forKey: pendingKey)
            pendingCreation = nil
            creationError = nil
            error = nil
        } catch { self.error = OperationFailure(error, fallback: String(localized: "无法放弃重试")) }
    }

    private var canCreate: Bool {
        !creating && available && pendingCreation == nil && (project != nil || projectless)
            && catalogCurrent && currentCatalog?.available != false && remoteError == nil
    }

    private func create(retry: Bool = false) {
        guard !creating, available, retry ? pendingCreation != nil : canCreate && composer.canSend else { return }
        if quickChat, composer.uploaded.contains(where: { $0.size > BudgetsKt.FILE_BUDGET_INLINE_ATTACHMENT_BYTES }) {
            composer.notice = String(localized: "附件超过 24 MiB")
            return
        }
        if pendingCreation == nil, !quickChat, slashContextKey == catalogContextKey,
           composer.submissionRoute(slash, capabilities: currentCatalog?.capabilities) == .reject { return }
        creating = true
        prewarm.sent()
        creationError = nil
        workbench.sharedSkipped = 0
        error = nil
        let intent = workbench.creationNavigationIntent
        let rememberSelection = !retry
        let composer = self.composer
        let submission = composer.submission()
        let selectedProjectId = project?.id
        let selectedBackend = backend
        let selectedProfile = profileId
        let selectedModel = effectiveModel
        let selectedMode = effectiveMode
        let selectedApproval = quickChat ? nil : approval
        let selectedReferences = quickChat ? [] : workbench.references(for: selectedProjectId)
        let localProject = !workbench.isRemoteProject(project)
        let selectedTools = quickChat
            ? (groups: nil, off: nil)
            : tools.creation(
                capabilities: currentCatalog?.capabilities, agent: backend, projectId: selectedProjectId, scope: toolsScope,
                servers: workbench.servers, linkedStatus: workbench.linkedStatus,
                allowAgents: true, allowLocalTools: localProject, allowServers: localProject
            )
        Task {
            do {
                let request: PendingSessionCreation
                if let pendingCreation, retry, (pendingCreation.targetServerId ?? "") == serverId { request = pendingCreation }
                else {
                    guard !retry, workbench.homeServerId == serverId,
                          selectedProjectId.map({ workbench.serverOf($0) == serverId }) ?? serverId.isEmpty else {
                        throw CancellationError()
                    }
                    request = try workbench.store.prepareCreation(
                        projectId: selectedProjectId, prompt: submission.text, attachments: submission.attachments,
                        backendId: nil, backendProfileId: selectedProfile, model: selectedModel, mode: selectedMode,
                        approval: selectedApproval, context: selectedReferences, agentId: selectedBackend,
                        toolGroups: selectedTools.groups, extensionsOff: selectedTools.off
                    )
                    pendingCreation = request
                    UserDefaults.standard.set(request.id, forKey: pendingKey)
                    composer.flushDraft()
                    guard UserDefaults.standard.synchronize() else { throw SettingsFailure(String(localized: "无法保存任务草稿")) }
                }
                _ = try await workbench.createPreparedSession(request, intent: intent, rememberSelection: rememberSelection)
                if request.body.projectId == selectedProjectId, request.body.initialMessage?.text == submission.text,
                   Set(request.body.initialMessage?.attachments?.map(\.id) ?? []) == Set(submission.attachments.map(\.id)) {
                    composer.clear(sent: submission)
                }
                composer.flushDraft()
                guard UserDefaults.standard.synchronize() else { throw SettingsFailure(String(localized: "无法保存任务草稿")) }
                UserDefaults.standard.removeObject(forKey: pendingKey)
                guard UserDefaults.standard.synchronize() else { throw SettingsFailure(String(localized: "无法保存任务草稿")) }
                try workbench.store.acknowledgePreparedCreation(id: request.id)
                pendingCreation = nil
            } catch {
                let rejection = ((error as NSError).userInfo["KotlinException"] as? RiffetHttpException)
                    .flatMap { TimelineFormatKt.presentCreationFailure(error: $0) }
                if rejection != nil, let request = pendingCreation {
                    do {
                        try workbench.store.discardPreparedCreation(id: request.id)
                        UserDefaults.standard.removeObject(forKey: pendingKey)
                        pendingCreation = nil
                    } catch { /* Keep the request if clearing its durable record fails. */ }
                }
                prewarm.sendFailed()
                let failure = OperationFailure(error, fallback: String(localized: "无法创建会话"))
                creationError = FailureDisplay(message: failure.message, code: rejection?.code ?? error.riffetCode,
                                               detail: rejection?.detail ?? failure.detail, recoveryTarget: rejection?.recoveryTarget)
            }
            creating = false
        }
    }

}

/// A card on the home page for starting something other than a prompt.
struct QuickAction: View {
    let symbol: String
    let title: String
    let detail: String
    let action: () -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            // Centred, so a tile without a detail line sits level with one that has it.
            HStack(spacing: Space.md) {
                Image(icon: symbol)
                    .font(.riffet(size: S(14)))
                    .foregroundStyle(palette.fg2)
                    .frame(width: 32, height: 32)
                    .background(palette.bgMuted, in: RoundedRectangle(cornerRadius: Radius.control, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.riffet(size: S(13), weight: .medium)).foregroundStyle(palette.fg)
                    if !detail.isEmpty {
                        Text(detail).font(.riffet(size: S(12))).foregroundStyle(palette.fg3)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Space.md + 2)
            .padding(.vertical, Space.md)
            .background(hovering ? palette.bgSubtle : palette.bgElevated, in: RoundedRectangle(cornerRadius: Radius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Radius.card, style: .continuous).strokeBorder(palette.line, lineWidth: 1))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(enabled ? 1 : 0.5)
        .onHover { hovering = $0 }
        .animation(reduceMotion ? nil : Motion.fast, value: hovering)
    }
}
