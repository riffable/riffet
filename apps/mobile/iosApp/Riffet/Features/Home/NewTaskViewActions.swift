import SwiftUI
import RiffetKit

// MARK: - Projectless Options, Picker Actions, Catalog Loading & Task Creation

extension NewTaskView {
    /// Projectless tasks read the server-wide catalog and use the same model and tool controls.
    var projectlessOptions: some View {
        let offered = activeBackends.filter(\.available)
        let entry = catalog ?? offered.first { $0.agent == agent }
        let profiles = entry?.profiles ?? []
        return RiffetForm {
            if !offered.isEmpty {
                Section {
                    RiffetPickerRow(title: String(localized: "Agent", bundle: .riffet),
                                    options: offered.map { .init(id: $0.agent, title: workbench.agentLabel($0.agent, serverID: activeServerID)) },
                                    selection: Binding(get: { agent }, set: { resetAgent(to: $0) }))
                    if profiles.count > 1 {
                        RiffetPickerRow(title: String(localized: "服务商配置", bundle: .riffet),
                                        options: profiles.map { .init(id: $0.id, title: $0.name) },
                                        selection: Binding(get: { draft.profileID ?? profiles.first { $0.isDefault?.boolValue == true }?.id ?? profiles[0].id },
                                                           set: { draft.profileID = $0; draft.model = nil; draft.mode = nil; draft.approval = nil }))
                    }
                }
            }
            if loadingCatalog {
                Section { ProgressView() }
            } else if let catalogError {
                RiffetNotice.section(.error, catalogError, actionTitle: String(localized: "重新读取", bundle: .riffet)) {
                    Task { await loadCatalog(reload: true) }
                }
            } else if let catalog, catalog.available {
                let choice = NativeConfigurationSummary.choice(catalog: catalog, draft: draft, settings: settings)
                if catalog.capabilities.supportsModelSelection && !catalog.models.isEmpty {
                    Section {
                        RiffetPickerRow(title: String(localized: "模型", bundle: .riffet),
                                        options: catalog.models.map { .init(id: $0.value, title: cleanLabel(value: $0.name)) },
                                        selection: Binding(get: { resolveModelSelection(catalog: catalog.models, selection: draft.model).model },
                                                           set: { draft.model = pickedSelection(catalog: catalog.models, model: $0, currentSelection: draft.model, remembered: nil) }))
                    }
                    ModelParameterSection(catalog: catalog.models, selection: draft.model, settingsControls: true) { draft.model = $0 }
                }
                if catalog.capabilities.supportsModeSelection && !catalog.capabilities.modes.isEmpty {
                    Section {
                        RiffetPickerRow(title: String(localized: "工作模式", bundle: .riffet),
                                        options: catalog.capabilities.modes.map { .init(id: Optional($0.id), title: $0.label) },
                                        selection: Binding(get: { choice.mode }, set: { draft.mode = $0 }))
                    }
                }
                if catalog.capabilities.supportsPermissionSelection && !catalog.capabilities.permissions.isEmpty {
                    Section {
                        RiffetPickerRow(title: String(localized: "权限模式", bundle: .riffet),
                                        options: catalog.capabilities.permissions.map { .init(id: Optional($0.id), title: $0.label) },
                                        selection: Binding(get: { choice.approval }, set: { draft.approval = $0 }))
                    }
                }
                if showsToolsInPlus {
                    Section {
                        ToolsPickerLink(value: pickedTools, devices: localToolsSupported ? toolDevices.devices : nil, onChange: pickTools,
                                        plugins: localToolsSupported ? toolDevices.plugins : nil, servers: localToolsSupported ? workbench.list.servers : [],
                                        linkedStatus: workbench.list.linkedStatus, agents: offersTools, allowServers: localToolsSupported, extensions: extensions)
                    }
                }
            }
        }
        .navigationTitle(String(localized: "Agent 与模型", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
    }

    var projectChoices: some View {
        ProjectSheet(workbench: workbench, selection: project?.id, serverID: homeServerOptions.isEmpty ? nil : activeServerID,
                     onBrowse: { browsing = true }, onSelectProjectless: sceneLayout ? selectProjectless : nil,
                     projectlessSelected: projectless) {
            projects = false; sceneProjects = false
            if let picked = $0 { pickedServerID = ""; draft.projectID = picked.id }
        }
    }

    private func selectProjectless() {
        guard !hasAttachments, !locked else { return }
        pickedServerID = activeServerID
        draft.projectID = ""
        if AgentID.normalized(draft.backendName) == AgentID.chat {
            resetAgent(to: agent)
        }
    }

    /// What the centre and the folded bar show: the project and its server, the brand while setting up.
    var place: NewSessionPlace {
        let serverName = activeServer?.name ?? HomeServersKt.selfServerName(list: workbench.homeList) ?? workbench.baseURL.host() ?? ""
        let online = activeServer.flatMap { $0.isSelf ? nil : $0.online } ?? workbench.serverReachable
        let serverSwitch = homeServerOptions.count > 1
        if setupShown {
            return NewSessionPlace(title: "Riffet", switchable: false, server: serverName, online: online, serverSwitch: serverSwitch)
        }
        guard projectless || project != nil || workbench.list.loaded else {
            return NewSessionPlace(title: nil, switchable: false, server: nil, online: false)
        }
        let title = projectless ? String(localized: "无项目任务", bundle: .riffet) : project?.name ?? String(localized: "选择项目", bundle: .riffet)
        return NewSessionPlace(title: title, switchable: true, server: serverName,
                               online: online, running: project == nil ? 0 : projectRunning, serverSwitch: serverSwitch)
    }

    struct RunningKey: Equatable { let list: HeldIdentity; let project: String?; let serverID: String }

    /// The project's group as the session list draws it (worktrees under their origin, no team sessions), counted.
    func countRunning() async {
        guard sceneLayout, let id = project?.id else { projectRunning = 0; return }
        let count = await workbench.homeListPresentation.runningCount(projectID: id, serverID: activeServerID, projects: projectIndex)
        // The detached count runs on when the task is cancelled: a slower one for an older list must not land last.
        guard !Task.isCancelled else { return }
        if count != projectRunning { projectRunning = count }
    }

    func openProjects() {
        guard !hasAttachments, !locked else { return }
        endWriting()
        sceneProjects = true
    }

    func openServers() {
        guard homeServerOptions.count > 1, !hasAttachments, !locked else { return }
        endWriting()
        servers = true
    }

    var showsToolsInPlus: Bool { offersTools || extensions != nil }
    var toolsSummaryInPlus: String {
        ToolsPick.summary(pickedTools, off: extensions != nil ? extensionsOff.count : 0, switches: extensions != nil)
    }

    var plusCiteTitle: String {
        if citesFiles && citesSessions { return String(localized: "引用文件或会话", bundle: .riffet) }
        return citesSessions ? String(localized: "引用会话", bundle: .riffet) : String(localized: "引用项目文件", bundle: .riffet)
    }

    var plusOffered: Set<HomePlusSheet.Pick> {
        var offered: Set<HomePlusSheet.Pick> = []
        if canAttach { offered.formUnion([.photos, .files]) }
        if citesFiles || citesSessions { offered.insert(.cite) }
        if project != nil && agent != AgentID.chat { offered.insert(.commandsSkills) }
        if showsToolsInPlus { offered.insert(.tools) }
        if activeServerID.isEmpty { offered.insert(.importTerminal) }
        return offered
    }

    func runPlusPending() {
        guard let pick = plusPending else { return }
        plusPending = nil
        switch pick {
        case .photos: photos = true
        case .files: files = true
        case .cite: insertTrigger("@")
        case .commandsSkills: insertTrigger("/")
        case .tools: toolsSheet = true
        case .importTerminal: importAll = false; importing = true
        }
    }

    func runPanelPending() {
        guard let next = panelPending else { return }
        panelPending = nil
        switch next {
        case .terminalSessions: importAll = true; importing = true
        case .downloads: downloadsOpen = true
        case let .session(id, _): onOpenSession(id)
        case let .approval(serverID, key): openPendingApproval(PendingApproval(serverID: serverID, key: key))
        }
    }

    func finishProjectBrowse() {
        if browsing { browsing = false; directories = true }
    }

    func openModelPanel() {
        guard !sending, draft.pendingCreationID == nil else { return }
        endWriting()
        // Publish the text field's focus teardown before requesting another UIKit presentation,
        // without inserting a wall-clock delay into the interaction.
        Task { @MainActor in
            await Task.yield()
            guard !sending, draft.pendingCreationID == nil else { return }
            modelPanel = true
        }
    }

    func selectHomeServer(_ targetID: String) {
        guard targetID != activeServerID else { return }
        resetAgent(to: nil)
        if projectless {
            pickedServerID = targetID
            return
        }
        if let preferred = HomeServersKt.preferredProjectForServer(list: workbench.list, serverId: targetID) {
            pickedServerID = ""
            draft.projectID = preferred.id
            return
        }
        pickedServerID = targetID
        draft.projectID = nil
        directories = true
    }

    var citesFiles: Bool { assistant == nil && !projectless && agent != AgentID.chat }
    var citesSessions: Bool { catalog?.capabilities.supportsSessionReferences == true }
    var slashKey: String { workbench.baseURL.absoluteString + "|" + contextKey }

    func updateMenu(_ value: String) {
        guard draft.projectID != nil, let token = ComposerMenuToken.detect(in: value),
              token.kind == .slash || citesFiles || citesSessions else {
            if menu != nil { menu = nil }
            return
        }
        if menu != token { menu = token }
    }

    /// The plus menu's entries put the sigil in the draft, which opens the docked menu.
    func insertTrigger(_ sigil: String) {
        if let last = draft.text.last, !last.isWhitespace { draft.text += " " }
        draft.text += sigil
        beginWriting()
    }

    func loadCatalog(reload: Bool = false) async {
        let serverID = activeServerID
        let projectID = project?.id
        let key = contextKey
        if projectID == nil && serverID.isEmpty && !projectless {
            loadedCatalog = nil; catalogError = nil; loadingCatalog = false
            return
        }
        if !serverID.isEmpty, activeBackends.isEmpty {
            await workbench.loadRemoteConfig(serverID: serverID)
        }
        guard !Task.isCancelled, contextKey == key else { return }
        if draft.profileID == nil, draft.model == nil,
           let savedProfile = settings?.defaultsFor(agent: agent)?.profileId,
           activeBackends.first(where: { $0.agent == agent })?.profiles.contains(where: { $0.id == savedProfile }) == true {
            draft.profileID = savedProfile
            return // The context-key task restarts for the saved provider before loading its catalog.
        }
        if !reload, let cached = workbench.cachedCatalog(agent, profileID: draft.profileID, projectID: projectID, serverID: serverID) {
            if loadedCatalog?.entry !== cached || loadedCatalog?.key != key { loadedCatalog = (key, cached) }
            loadingCatalog = false; catalogError = nil
        } else {
            loadingCatalog = true; catalogError = nil
        }
        do {
            guard let loaded = try await workbench.loadCatalog(agent, profileID: draft.profileID, projectID: projectID, reload: reload, serverID: serverID) else {
                throw ClientFailure(String(localized: "Mac 未返回此 Agent 的模型与配置，请重试读取。", bundle: .riffet))
            }
            guard !Task.isCancelled, contextKey == key else { return }
            if draft.profileID == nil, draft.model == nil,
               let savedProfile = settings?.defaultsFor(agent: agent)?.profileId,
               loaded.profiles.contains(where: { $0.id == savedProfile }) {
                draft.profileID = savedProfile; loadingCatalog = false
                return
            }
            loadedCatalog = (key, loaded); loadingCatalog = false
            let choice = NativeConfigurationSummary.choice(catalog: loaded, draft: draft, settings: settings)
            if draft.model != choice.model { draft.model = choice.model }
            if let mode = draft.mode, mode != choice.mode { draft.mode = nil }
            if let approval = draft.approval, approval != choice.approval || approval == settings?.defaultsFor(agent: agent)?.approval { draft.approval = nil }
        } catch is CancellationError {
            if !Task.isCancelled, contextKey == key { loadingCatalog = false }
        } catch {
            guard !Task.isCancelled, contextKey == key else { return }
            catalogError = error.riffetMessage; loadedCatalog = nil; loadingCatalog = false
        }
    }

    private func resetAgent(to selected: String?) {
        draft.backendName = selected
        draft.profileID = nil; draft.model = nil; draft.mode = nil; draft.approval = nil
    }

    func recoverTaskCreation() {
        PendingTaskRecovery.recover(draft: draft, workbench: workbench, pickedServerID: &pickedServerID)
    }

    var picked: (Result<[ImportedAttachment], Error>) -> Void {
        guard projectless else { return draft.attachmentReceiver(workbench: workbench, projectID: project?.id) }
        return { result in
            switch result {
            case .success(let files): uploadProjectless(files)
            case .failure(let error):
                if projectless && activeServerID.isEmpty { draft.error = error.riffetMessage }
            }
        }
    }

    /// The page owns the in-flight task, and the existing draft owns any staged file after it is saved.
    func uploadProjectless(_ imports: [ImportedAttachment], retry: ImportedAttachment? = nil) {
        guard projectless, activeServerID.isEmpty, !locked, !uploading, workbench.api != nil,
              AppModel.shared.workbench === workbench else {
            imports.forEach { $0.removeLocalCopy() }
            return
        }
        projectlessUpload = ProjectlessAttachmentUploader.start(
            imports: imports,
            retry: retry,
            draft: draft,
            workbench: workbench,
            onFinish: { projectlessUpload = nil }
        )
    }

    func start() async {
        guard !sending, serverUnavailableReason == nil else { return }
        sending = true; draft.error = nil
        defer { sending = false }
        do {
            let request: PendingSessionCreation
            if let id = draft.pendingCreationID, let saved = try workbench.store.pendingCreation(id: id) {
                request = saved
            } else {
                guard (project != nil || projectless), draft.canSend, !uploading, let catalog, catalog.available else { return }
                if agent == AgentID.chat, draft.attachments.contains(where: { $0.size > BudgetsKt.FILE_BUDGET_INLINE_ATTACHMENT_BYTES }) {
                    draft.error = AttachmentImportError.tooLarge.localizedDescription
                    return
                }
                let commands = slash.catalog(for: slashKey)
                guard slashSubmission(text: draft.text, catalog: commands, capabilities: catalog.capabilities) != .reject else {
                    draft.error = L10n.shared.errorText(code: "COMMAND_UNAVAILABLE", params: [:], message: "")
                    return
                }
                let choice = NativeConfigurationSummary.choice(catalog: catalog, draft: draft, settings: settings)
                // For a member / assistant composer, omit `toolGroups` unless the user edited them here so
                // the server authoritatively applies the member's configured defaults.
                let submitToolGroups: [String]? = if !offersTools {
                    nil
                } else if isMemberComposer {
                    memberToolsEdited ? pickedTools : nil
                } else {
                    pickedTools
                }
                let disabledExtensions = extensions != nil && !extensionsOff.isEmpty ? extensionsOff : nil
                if projectless {
                    draft.save()
                    request = try await workbench.store.prepareDraftCreation(draftId: "new", serverId: activeServerID,
                        agentMemberId: nil, projectId: nil, prompt: draft.text, attachments: draft.attachments,
                        backendId: AgentID.builtin(agent), backendProfileId: draft.profileID, model: draft.model,
                        mode: choice.mode, approval: choice.approval, context: draft.references, agentId: agent,
                        toolGroups: submitToolGroups, extensionsOff: disabledExtensions)
                } else {
                    request = try workbench.store.prepareMemberCreation(agentMemberId: member?.id, projectId: project?.id,
                        prompt: draft.text, attachments: draft.attachments, backendId: AgentID.builtin(agent),
                        backendProfileId: draft.profileID, model: draft.model, mode: choice.mode, approval: choice.approval,
                        context: draft.references, agentId: agent, toolGroups: submitToolGroups, extensionsOff: disabledExtensions)
                }
                draft.pendingCreationID = request.id
            }
            prewarm.sent()
            let session: Session
            do { session = try await workbench.store.createPreparedSession(request: request) }
            catch { prewarm.sendFailed(); throw error }
            let input = request.body.initialMessage
            let ids = Set(input?.attachments?.map(\.id) ?? [])
            draft.mode = nil
            draft.approval = nil
            draft.clear(sentText: input?.text ?? "", sentAttachments: draft.attachments.filter { ids.contains($0.id) }, sentReferences: draft.references)
            draft.save()
            try workbench.store.acknowledgePreparedCreation(id: request.id)
            draft.pendingCreationID = nil
            endWriting()
            // Every device opens the member's composer on what this one started with.
            if let member, let api = workbench.api {
                if let saved = try? await api.rememberMemberTarget(id: member.id, backendId: agent, profileId: draft.profileID, model: draft.model) {
                    workbench.store.applyTeamMember(member: saved)
                }
            }
            onStart(session)
        } catch { draft.handleCreationFailure(error, store: workbench.store) }
    }
}
