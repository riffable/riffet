import SwiftUI
import RiffetKit

struct NewTaskView: View {
    let workbench: Workbench
    let onStart: (Session) -> Void
    /// Opens an existing session (one referenced from this page) in the same stack.
    var onOpenSession: (String) -> Void = { _ in }
    /// Set for the assistant's page: its project, its own draft and choice of agent, and its setup cards in place of the terminal tools.
    var assistant: AssistantSetup? = nil
    /// Set with `assistant` for a team member's page: its project, Agents, remembered choice and draft.
    var member: AgentMember? = nil
    /// A fresh member's conversations above the composer, which then sits at the bottom of the page.
    var pageContent: AnyView? = nil
    @State private var assistantPage: AssistantPage?
    @State private var projects = false
    /// The project sheet opened from the new-session page's name (the setup card and the project line own `projects`).
    @State private var sceneProjects = false
    /// Sessions running in the page's project, counted once per list and selection.
    @State private var projectRunning = 0
    @State private var projectIndex = SessionProjectIndex()
    @State private var servers = false
    @State private var browsing = false
    @State private var directories = false
    /// Linked server explicitly picked while it has no registered projects yet (`""` is entry).
    @State private var pickedServerID = ""
    /// 跳过 on the setup card's project step: the composer returns without a project.
    @State private var setupSkipped = false
    /// The model chip's picker panel.
    @State private var modelPanel = false
    @State private var files = false
    @State private var photos = false
    @State private var projectlessUpload: Task<Void, Never>?
    /// The `/` or `@` token being typed: its menu docks above the card, as in a conversation.
    @State private var menu: ComposerMenuToken?
    @State private var slash = ComposerSlashCatalog()
    @State private var importing = false
    @State private var loadedCatalog: (key: String, entry: NativeBackendCatalogEntry)?
    @State private var loadingCatalog = false
    @State private var catalogError: String?
    @State private var sending = false
    @State private var discardPending = false
    @State private var toolDevices = ToolDevices()
    @State private var toolsCache = RememberedToolsCache()
    /// Per-member tool-group override; kept separate from the regular conversation preference.
    @State private var memberToolPick: (key: String, groups: [String])?
    /// MCP servers and Skills switched off for this task only; a new one starts with everything on.
    @State private var extensionsOff: [String] = []
    /// A warm CLI held for this page's choice while it is open; a send hands it to the new conversation.
    @State private var prewarm = PrewarmLease()
    @FocusState private var writing: Bool
    @State private var voice = ComposerVoice()
    /// The new-session page's fold (mobile.md §9.13): the keyboard's travel.
    @State private var travel = KeyboardTravel()
    /// The composer's `+` sheet, and what it picked that opens a sheet of its own once it has gone.
    @State private var plusOpen = false
    @State private var plusPending: HomePlusSheet.Pick?
    /// The 技能与工具 sheet opened directly from `+`.
    @State private var toolsSheet = false
    /// The left panel (mobile.md §2.7), and what it hands back to open once it has gone.
    @State private var panelOpen = false
    @State private var panelPending: WorkbenchPanel.After?
    @State private var shell = NewSessionShellState()
    @State private var downloadsOpen = false
    @State private var downloaded: ImportedAttachment?
    /// The file picked in 下载, previewed once the picker's sheet is gone (two sheets cannot change in one update).
    @State private var downloadedPending: ImportedAttachment?
    /// 终端会话 from the panel lists every project's; the `+` sheet's starts in this one.
    @State private var importAll = false
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.padLayout) private var padLayout
    @Environment(\.padScene) private var padScene
    @Environment(\.palette) private var palette
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.verticalSizeClass) private var verticalSize
    @Environment(AppModel.self) private var appModel
    private var compact: Bool { verticalSize == .compact }
    /// The 新会话 tab's own page: the 雾面 scene and the composer docked at the bottom. The assistant's and a member's
    /// pages keep the mark-and-cards layout.
    private var sceneLayout: Bool { assistant == nil && member == nil && pageContent == nil }
    /// A short landscape window, or the composer at the bottom of a member's page: the input starts at two lines.
    private var tight: Bool { compact || pageContent != nil }
    private var markHidden: Bool { writing || compact }
    /// The quick-chat project, whose sessions are not tasks: a pending creation in it is not this page's.
    /// The assistant keeps its own draft, apart from the task's.
    private var draft: MessageDraft { workbench.drafts.draft(member.map { "member." + $0.id } ?? (assistant != nil ? "assistant" : "new")) }
    // The draft already persists its target. An empty value is an explicit projectless choice;
    // nil is the initial state before the user has chosen a target. Only real project IDs reach APIs.
    private var projectless: Bool { sceneLayout && draft.projectID == "" }
    private var canAttach: Bool { project != nil || (projectless && activeServerID.isEmpty) }
    private var uploading: Bool { draft.uploading || projectlessUpload != nil }
    private var homeServerOptions: [HomeServerOption] {
        assistant == nil && member == nil ? workbench.homeServerOptions : []
    }
    private var activeServerID: String {
        if projectless { return pickedServerID }
        guard !homeServerOptions.isEmpty else { return "" }
        if !pickedServerID.isEmpty, homeServerOptions.contains(where: { $0.id == pickedServerID && $0.usable }) {
            return pickedServerID
        }
        if let id = draft.projectID, let found = workbench.projects.first(where: { $0.id == id }) {
            return workbench.serverOf(found.id)
        }
        return ""
    }
    private var activeServer: HomeServerOption? {
        homeServerOptions.first { $0.id == activeServerID }
    }
    private var activeBackends: [NativeBackendCatalogEntry] {
        let backends = activeServerID.isEmpty ? workbench.backends : workbench.backends(for: activeServerID)
        return projectless ? backends.filter { $0.agent != AgentID.chat } : backends
    }
    private var serverUnavailableReason: String? {
        if !activeServerID.isEmpty && activeServer == nil { return String(localized: "未连接服务器", bundle: .riffet) }
        return activeServer?.usable == false ? activeServer?.reason : nil
    }
    /// The settings the composer's defaults come from: the assistant's own choice stands in for the agent's;
    /// a linked server uses its own read-only defaults (`docs/SERVER-LINKS.md §5`).
    private var settings: AppSettings? {
        if let member { return workbench.memberSettings(member) }
        if assistant != nil { return AssistantKt.assistantSettings(settings: workbench.settings, backends: workbench.backends, member: nil) }
        return activeServerID.isEmpty ? workbench.settings : workbench.settings(for: activeServerID)
    }
    private var catalog: NativeBackendCatalogEntry? {
        guard let loadedCatalog, loadedCatalog.key == contextKey else { return nil }
        return loadedCatalog.entry
    }
    /// The Agent's wire id: built in or a plugin's (docs/design/plugin-clients.md §5.2).
    private var agent: String {
        let restricted = assistant != nil || member != nil
        let picked = AgentID.normalized(draft.backendName)
        if !activeServerID.isEmpty {
            let list = activeBackends
            if let chosen = list.first(where: { $0.agent == picked }) { return chosen.agent }
            if let saved = workbench.remoteHomeChoice(for: activeServerID)?.agent,
               list.contains(where: { $0.agent == saved }) { return saved }
            if let initial = HomeServersKt.initialRemoteHomeChoice(backends: list, settings: settings) { return initial.agent }
            return list.first(where: { $0.available })?.agent ?? list.first?.agent ?? "claude"
        }
        let offered = restricted ? workbench.memberBackends : activeBackends
        if let chosen = offered.first(where: { $0.agent == picked }) { return chosen.agent }
        let saved = member?.target?.backendId ?? settings?.defaultAgent
        if restricted && saved == "traex" { return "traex" }
        return saved.flatMap { id in offered.first { $0.agent == id }?.agent }
            ?? offered.first(where: { $0.available && $0.agent != AgentID.chat })?.agent ?? "claude"
    }
    private var project: Project? {
        if let member { return workbench.project(member.projectId) }
        if assistant != nil { return workbench.list.projects.first(where: { $0.isAssistant && $0.archivedAt == nil }) }
        guard !projectless, let found = workbench.projects.first(where: { $0.id == draft.projectID }) else { return nil }
        if !homeServerOptions.isEmpty, workbench.serverOf(found.id) != activeServerID { return nil }
        return found
    }
    private var needsRemoteDirectory: Bool {
        assistant == nil && member == nil && !projectless && !activeServerID.isEmpty && project == nil
    }
    /// What a warm CLI is held for: only an Agent that keeps one (Cursor) on the entry server.
    private var prewarmBody: PrewarmBody? {
        guard activeServerID.isEmpty, let project, let catalog, catalog.capabilities.supportsPrewarm?.boolValue == true else { return nil }
        let choice = NativeConfigurationSummary.choice(catalog: catalog, draft: draft, settings: settings)
        return PrewarmBody(projectId: project.id, backendId: AgentID.builtin(agent), backendProfileId: draft.profileID, model: draft.model,
                           mode: choice.mode, approval: choice.approval, agentId: AgentID.builtin(agent) == nil ? agent : nil, claimId: nil)
    }
    private var toolsKey: String { "riffet.ios.\(workbench.baseURL.absoluteString).tool-groups" }
    /// The member whose configured tool groups this composer inherits.
    private var effectiveMember: AgentMember? { member }
    private var isMemberComposer: Bool { effectiveMember != nil || assistant != nil }
    private var memberToolsKey: String {
        if let m = effectiveMember {
            return "\(m.id)\u{0000}\((m.toolGroups ?? []).joined(separator: ","))"
        }
        return assistant != nil ? "assistant" : ""
    }
    private var memberToolsEdited: Bool { isMemberComposer && memberToolPick?.key == memberToolsKey }
    /// Where linked servers are remembered: the project, or one shared scope for conversations without a project.
    private var serverScope: String? {
        if projectless { return ToolGroups.shared.PROJECTLESS_SCOPE }
        guard let project else { return nil }
        return project.system == "task-workspace" ? ToolGroups.shared.PROJECTLESS_SCOPE : project.id
    }
    private var rawTools: [String] {
        if isMemberComposer {
            if let pick = memberToolPick, pick.key == memberToolsKey { return pick.groups }
            return ToolGroups.shared.picks(groups: effectiveMember?.toolGroups)
        }
        return toolsCache.groups(for: toolsKey, scope: serverScope)
    }
    private var offersTools: Bool { agent != AgentID.chat && catalog?.capabilities.supportsRiffetTools == true }
    private var localToolsSupported: Bool { activeServerID.isEmpty && offersTools }
    private var pickedTools: [String] {
        ToolsPick.offeredPicks(
            devices: localToolsSupported ? toolDevices.devices : nil,
            value: rawTools,
            plugins: localToolsSupported ? toolDevices.plugins : nil,
            servers: localToolsSupported ? workbench.list.servers : [],
            linkedStatus: workbench.list.linkedStatus,
            agents: offersTools,
            allowServers: localToolsSupported,
            keepSelectedUnavailable: isMemberComposer
        )
    }
    private var extensions: ExtensionsPick? {
        ExtensionsPick.make(workbench: workbench, allowed: project != nil, capabilities: catalog?.capabilities, agent: agent,
                            profileId: draft.profileID, projectId: project?.id, off: extensionsOff,
                            onChange: { extensionsOff = ExtensionsOff.shared.clean(value: $0) })
    }
    private var extensionsKey: String { "\(activeServerID)|\(agent)|\(draft.profileID ?? "")|\(project?.id ?? "")" }
    private func pickTools(_ groups: [String]) {
        let cleaned = ToolGroups.shared.picks(groups: groups)
        if isMemberComposer {
            memberToolPick = (key: memberToolsKey, groups: cleaned)
            return
        }
        let scope = serverScope
        AppStateDefaults.store.set(ToolGroups.shared.encode(groups: cleaned), forKey: toolsKey)
        if let scope {
            let key = toolsKey + ".servers"
            AppStateDefaults.store.set(ToolGroups.shared.encodeServers(raw: AppStateDefaults.store.string(forKey: key), scope: scope, groups: cleaned), forKey: key)
        }
        // Replacing the cache publishes the explicit pick; filling it on a read leaves the view alone.
        let cache = RememberedToolsCache()
        cache.entry = (toolsKey, scope, cleaned)
        toolsCache = cache
    }
    private var contextKey: String { "\(activeServerID)|\(projectless)|\(agent)|\(draft.profileID ?? "")|\(project?.id ?? "")|\(workbench.list.backendRevision)|\(activeBackends.count)" }
    var body: some View {
        presentedBody
        .focusedSceneValue(\.workbenchSend, canStart && !voice.dictating ? { Task { await start() } } : nil)
        .task {
            if sceneLayout { recoverTaskCreation() }
            if draft.backendName == nil { draft.backendName = agent }
            // Project and model are choices the user makes before opening the keyboard.
        }
        .task(id: activeServerID) {
            if !activeServerID.isEmpty { await workbench.loadRemoteConfig(serverID: activeServerID) }
        }
        .task(id: contextKey) { await loadCatalog() }
        .modifier(ComposerSlashLoader(key: slashKey, draft: draft, token: menu, slash: $slash) {
            guard let api = workbench.apiForServer(activeServerID) else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
            return try await api.agentSlashCatalog(agentId: agent, projectId: project?.id, profileId: draft.profileID, sessionId: nil, global: project == nil)
        })
        .task(id: RunningKey(list: HeldIdentity(workbench.homeListPresentation), project: sceneLayout ? project?.id : nil, serverID: activeServerID)) { await countRunning() }
        .onChange(of: draft.projectID) { _, id in
            if !pickedServerID.isEmpty, let id, !id.isEmpty, workbench.serverOf(id) == pickedServerID { pickedServerID = "" }
        }
        // Conversation options can update the remembered servers while this page is away.
        .onAppear { prewarm.hold(api: workbench.api, body: prewarmBody); draft.dropBlankText(); toolsCache = RememberedToolsCache() }
        .onChange(of: prewarmBody) { _, body in prewarm.hold(api: workbench.api, body: body) }
        .onDisappear { projectlessUpload?.cancel(); draft.cancelUploads(); prewarm.close(); voice.teardown() }
        .onChange(of: writing) { _, now in
            if now, voice.mode { voice.setMode(false) }
            if !now { draft.dropBlankText() }
        }
        .onChange(of: voice.mode) { _, on in if on { writing = false } }
        .onChange(of: scenePhase) { _, phase in voice.scenePhaseChanged(phase) }
        .onChange(of: project?.id, initial: true) { previous, id in
            if previous != id { draft.cancelUploads() }
            if assistant != nil, let id, draft.projectID != id { draft.projectID = id }
        }
        .onChange(of: extensionsKey) { _, _ in extensionsOff = [] }
        .readsToolDevices(toolDevices, workbench: workbench, enabled: localToolsSupported)
    }

    private var modelSourceLabel: String? {
        activeServerID.isEmpty ? nil : activeServer.map { String(localized: "来自 \($0.name)", bundle: .riffet) }
    }

    private var presentedBody: some View {
        @Bindable var draft = draft
        return pageBody.riffetTypeBoundary()
        .navigationTitle(member != nil ? "" : assistant != nil ? String(localized: "个人助理", bundle: .riffet) : String(localized: "新会话", bundle: .riffet)).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if padLayout.isTablet && !padLayout.sidebarDocked {
                ToolbarItem(placement: .topBarLeading) {
                    Button { padScene?.sidebarOpen.toggle() } label: { Image(systemName: "line.3.horizontal") }
                        .accessibilityLabel(String(localized: "会话", bundle: .riffet)).accessibilityIdentifier("ipadSidebar")
                }
            }
            if sceneLayout {
                if !padLayout.isTablet {
                    ToolbarItem(placement: .topBarLeading) {
                        Button { writing = false; panelOpen = true } label: { Image(systemName: "line.3.horizontal") }
                            .tint(palette.fg)
                            .accessibilityLabel(String(localized: "打开侧栏", bundle: .riffet)).accessibilityIdentifier("newSessionMenu")
                    }
                }
                ToolbarItem(placement: .principal) {
                    NewSessionBarSwitcher(place: place, travel: travel, onTitle: openProjects)
                }
                if workbench.api != nil, let shellProject = project, !projectless {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button {
                            let expectedServer = activeServerID
                            shell.start(workbench: workbench, project: shellProject, serverID: expectedServer) {
                                project?.id == shellProject.id && activeServerID == expectedServer
                            }
                        } label: {
                            if shell.opening { TurningArc(color: palette.fg3).frame(width: RiffetMetrics.groupGap, height: RiffetMetrics.groupGap) }
                            else { Image(systemName: "terminal") }
                        }
                        .tint(palette.fg)
                        .disabled(shell.opening || serverUnavailableReason != nil || workbench.list.unreachable)
                        .accessibilityLabel(String(localized: "打开终端", bundle: .riffet)).accessibilityIdentifier("newSessionOpenTerminal")
                    }
                }
            } else if assistant == nil, let project, !padLayout.isTablet {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    NavigationLink { ProjectFilesView(workbench: workbench, project: project).modifier(PushedPageTabBar()) } label: { Image(systemName: "doc") }
                        .accessibilityLabel(String(localized: "文件", bundle: .riffet))
                    NavigationLink { ProjectChangesView(workbench: workbench, project: project).modifier(PushedPageTabBar()) } label: { Image(systemName: "arrow.triangle.branch") }
                        .accessibilityLabel(String(localized: "变更", bundle: .riffet))
                }
            }
        }
        .sheet(item: $assistantPage) { page in
            if let assistant {
                NavigationStack {
                    page.destination(workbench: workbench, setup: assistant)
                        .toolbar { if page != .rules { ToolbarItem(placement: .confirmationAction) { Button("完成") { assistantPage = nil } } } }
                }
            }
        }
        .sheet(isPresented: $directories) {
            ProjectPicker(workbench: workbench, selection: $draft.projectID, serverID: activeServerID, serverName: activeServer?.isSelf == false ? activeServer?.name : nil)
        }
        .sheet(isPresented: $importing) { ExternalSessionPicker(workbench: workbench, projectID: importAll ? nil : project?.id, open: onOpenSession) }
        .sheet(isPresented: $plusOpen, onDismiss: runPlusPending) {
            HomePlusSheet(
                title: place.title ?? String(localized: "新会话", bundle: .riffet),
                uploading: uploading,
                citeTitle: plusCiteTitle,
                toolsSummary: showsToolsInPlus ? toolsSummaryInPlus : nil,
                offered: plusOffered
            ) { pick in
                plusPending = pick
            }
        }
        .sheet(isPresented: $toolsSheet) {
            NavigationStack {
                ToolsPickerPage(
                    value: pickedTools,
                    devices: localToolsSupported ? toolDevices.devices : nil,
                    onChange: pickTools,
                    plugins: localToolsSupported ? toolDevices.plugins : nil,
                    servers: localToolsSupported ? workbench.list.servers : [],
                    linkedStatus: workbench.list.linkedStatus,
                    agents: offersTools,
                    allowServers: localToolsSupported,
                    extensions: extensions
                )
            }
            .presentationDetents(textSize.isAccessibilitySize ? [.large] : [.medium, .large])
        }
        .sheet(isPresented: $panelOpen, onDismiss: runPanelPending) {
            WorkbenchPanel(workbench: workbench, startIn: { id in
                guard !hasAttachments, !locked else { return }
                pickedServerID = ""; draft.projectID = id
            }, after: { panelPending = $0 }, projectLocked: hasAttachments || locked)
        }
        .sheet(isPresented: $downloadsOpen, onDismiss: { downloaded = downloadedPending; downloadedPending = nil }) { DocumentAttachmentPicker { result in
            if case let .success(files) = result { downloadedPending = files.first; files.dropFirst().forEach { $0.removeLocalCopy() } }
            downloadsOpen = false
        } }
        .sheet(isPresented: Binding(get: { downloaded != nil }, set: { if !$0 { downloaded?.removeLocalCopy(); downloaded = nil } })) {
            if let downloaded { FilePreview(url: downloaded.url) }
        }
        .onDisappear { shell.cancel() }
        .navigationDestination(isPresented: $shell.isPresented) {
            if let project { TerminalPage(workbench: workbench, projectID: project.id, terminalID: shell.terminalID).modifier(PushedPageTabBar()) }
        }
        .sheet(isPresented: $files) { DocumentAttachmentPicker(allowLargeFiles: agent != AgentID.chat) { [picked] in picked($0); files = false } }
        .sheet(isPresented: $photos) { PhotoAttachmentPicker(allowLargeFiles: agent != AgentID.chat) { [picked] in picked($0); photos = false } }
        .attachmentDrop(enabled: canAttach && !locked && !uploading, allowLargeFiles: agent != AgentID.chat, picked)
        .confirmationDialog("停止跟踪这次提交？", isPresented: $discardPending, titleVisibility: .visible) {
            Button("停止跟踪", role: .destructive) {
                do { if let id = draft.pendingCreationID { try workbench.store.discardPreparedCreation(id: id) }; draft.pendingCreationID = nil }
                catch { draft.error = error.riffetMessage }
            }
        } message: { Text("任务可能已创建，请先查看会话列表") }
    }
    private var projectChoices: some View {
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

    // MARK: - The new-session page (mobile.md §9.13)

    /// What the centre and the folded bar show: the project and its server, the brand while setting up.
    private var place: NewSessionPlace {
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

    private struct RunningKey: Equatable { let list: HeldIdentity; let project: String?; let serverID: String }

    /// The project's group as the session list draws it (worktrees under their origin, no team sessions), counted.
    private func countRunning() async {
        guard sceneLayout, let id = project?.id else { projectRunning = 0; return }
        let count = await workbench.homeListPresentation.runningCount(projectID: id, serverID: activeServerID, projects: projectIndex)
        // The detached count runs on when the task is cancelled: a slower one for an older list must not land last.
        guard !Task.isCancelled else { return }
        if count != projectRunning { projectRunning = count }
    }

    private func openProjects() {
        guard !hasAttachments, !locked else { return }
        writing = false
        sceneProjects = true
    }

    private var hasNotes: Bool {
        serverUnavailableReason != nil || (catalog?.available == false && catalog?.reason != nil)
            || draft.error != nil || draft.pendingCreationID != nil
    }

    private func openServers() {
        guard homeServerOptions.count > 1, !hasAttachments, !locked else { return }
        writing = false
        servers = true
    }

    /// Any sheet of this page is up: a keyboard rising in it is not the page's.
    private var sheetShown: Bool {
        plusOpen || toolsSheet || panelOpen || projects || sceneProjects || servers || directories || modelPanel || importing || files || photos || downloadsOpen || downloaded != nil
    }

    private var showsToolsInPlus: Bool { offersTools || extensions != nil }
    private var toolsSummaryInPlus: String {
        ToolsPick.summary(pickedTools, off: extensions != nil ? extensionsOff.count : 0, switches: extensions != nil)
    }

    private var plusCiteTitle: String {
        if citesFiles && citesSessions { return String(localized: "引用文件或会话", bundle: .riffet) }
        return citesSessions ? String(localized: "引用会话", bundle: .riffet) : String(localized: "引用项目文件", bundle: .riffet)
    }

    private var plusOffered: Set<HomePlusSheet.Pick> {
        var offered: Set<HomePlusSheet.Pick> = []
        if canAttach { offered.formUnion([.photos, .files]) }
        if citesFiles || citesSessions { offered.insert(.cite) }
        if project != nil && agent != AgentID.chat { offered.insert(.commandsSkills) }
        if showsToolsInPlus { offered.insert(.tools) }
        if activeServerID.isEmpty { offered.insert(.importTerminal) }
        return offered
    }

    private func runPlusPending() {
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

    private func runPanelPending() {
        guard let next = panelPending else { return }
        panelPending = nil
        switch next {
        case .terminalSessions: importAll = true; importing = true
        case .downloads: downloadsOpen = true
        case let .session(id, _): onOpenSession(id)
        case let .approval(serverID, key): appModel.pendingApproval = PendingApproval(serverID: serverID, key: key)
        }
    }

    private func finishProjectBrowse() {
        if browsing { browsing = false; directories = true }
    }

    /// The page's content: the centred composer under the brand mark, or a fresh member's conversations above a bottom composer.
    @ViewBuilder private var pageBody: some View {
        if sceneLayout {
            NewSessionPage(place: place, travel: travel, tablet: padLayout.isTablet, covered: sheetShown, onTitle: openProjects, onServer: openServers,
                           dismissKeyboard: { writing = false }) {
                VStack(alignment: .leading, spacing: 0) {
                    if hasNotes { notes.padding(.bottom, RiffetMetrics.floatingGap).riffetTypeBoundary() }
                    menuDock.riffetTypeBoundary()
                    cardSlot.riffetTypeBoundary()
                }
            }
            .riffetAdaptivePicker(isPresented: $sceneProjects, onDismiss: finishProjectBrowse) { projectChoices }
            .riffetAdaptivePicker(isPresented: $servers) {
                ServerPickerSheet(options: homeServerOptions, selectedID: activeServerID) { selectHomeServer($0) }
            }
        } else if let pageContent {
            pageContent
                .onTapGesture { writing = false }
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    VStack(alignment: .leading, spacing: 0) {
                        menuDock.riffetTypeBoundary()
                        cardSlot.riffetTypeBoundary()
                        notes.riffetTypeBoundary()
                    }
                    .padding(.horizontal, RiffetMetrics.pageInset).padding(.bottom, RiffetMetrics.floatingGap)
                }
        } else {
            ZStack {
                palette.bg.ignoresSafeArea().onTapGesture { writing = false }
                GeometryReader { viewport in
                ScrollView {
                    // The composer block sits at the page's vertical centre; the room above it holds the mark.
                    NewTaskLayout(minHeight: viewport.size.height, markShown: !markHidden, tablet: padLayout.isTablet) {
                        // Folded away while the keyboard is up or the screen is short, where the form needs the room.
                        LiveBrandMark(front: palette.fg, back: palette.accent)
                            .opacity(markHidden ? 0 : 1)
                            .allowsHitTesting(!markHidden)
                        VStack(alignment: .leading, spacing: 0) {
                            slot.riffetTypeBoundary()
                            menuDock.riffetTypeBoundary()
                            cardSlot.riffetTypeBoundary()
                        }
                        .padding(.horizontal, RiffetMetrics.pageInset).padding(.top, compact ? 4 : 8)
                        VStack(alignment: .leading, spacing: 0) {
                            notes.riffetTypeBoundary()
                            if assistant != nil {
                                assistantCards.padding(.top, 12).riffetTypeBoundary()
                            }
                        }
                        .padding(.horizontal, RiffetMetrics.pageInset).padding(.bottom, 24)
                    }
                    .riffetAnimation(RiffetMotion.spatial, value: markHidden)
                    .frame(maxWidth: padLayout.isTablet ? RiffetMetrics.readingWidth : .infinity)
                    .frame(maxWidth: .infinity)
                    .background { Color.clear.contentShape(Rectangle()).onTapGesture { writing = false } }
                }
                .scrollDismissesKeyboard(.interactively)
                }
            }
        }
    }
    private var voiceInput: Bool { workbench.settings?.voiceInput?.recognizer != nil }
    private var voiceActive: Bool { voice.mode && voiceInput }
    private var holdInFooter: Bool { voiceActive && !voice.textEmpty(draft) }
    private var locked: Bool { sending || draft.pendingCreationID != nil }
    private var hasAttachments: Bool { uploading || !draft.attachments.isEmpty || !draft.pendingFiles.isEmpty || !draft.references.isEmpty }
    private var canStart: Bool {
        !sending && serverUnavailableReason == nil && (draft.pendingCreationID != nil || (draft.canSend && !uploading && (project != nil || projectless) && !loadingCatalog && catalog?.available == true))
    }
    private func openModelPanel() {
        guard !sending, draft.pendingCreationID == nil else { return }
        writing = false
        // Publish the text field's focus teardown before requesting another UIKit presentation,
        // without inserting a wall-clock delay into the interaction.
        Task { @MainActor in
            await Task.yield()
            guard !sending, draft.pendingCreationID == nil else { return }
            modelPanel = true
        }
    }

    /// The setup card stands in the composer's place while there is no Agent or no project (patterns.md §1.5).
    private var setupShown: Bool { assistant == nil && !projectless && ConnectedSetupCard.needed(workbench, skipped: setupSkipped) }
    @ViewBuilder private var cardSlot: some View {
        if setupShown {
            ConnectedSetupCard(workbench: workbench, pickProject: { writing = false; projects = true },
                               skip: { withAnimation(RiffetMotion.unlessReduced(RiffetMotion.spatial, reduceMotion)) { setupSkipped = true } })
                .riffetAdaptivePicker(isPresented: $projects, onDismiss: finishProjectBrowse) { projectChoices }
        } else {
            card
        }
    }

    /// Input, attachments and the send row in one card.
    private var card: some View {
        @Bindable var draft = draft
        return VStack(alignment: .leading, spacing: 0) {
            if voiceActive && voice.textEmpty(draft) && !voice.handsFree {
                // Where the text field would be, its height: the top inset equals the gap above the send button, the
                // left edge is the text's and the right edge the send button's.
                holdBar(height: holdBarHeight).padding(.leading, RiffetMetrics.groupInset).padding(.trailing, Self.sendEdge)
                    .padding(.top, holdTop).padding(.bottom, holdTop - Self.sendInset).disabled(locked)
            } else {
            ComposerFieldLayout(key: writing ? nil : [AnyHashable(draft.text), AnyHashable(textSize), AnyHashable(compact)]) {
                TextField(assistant != nil ? LocalizedStringKey("发送消息…") : LocalizedStringKey("描述任务"), text: $draft.text, selection: voice.selectionBinding(draft), axis: .vertical)
                    .riffetFont(.body).lineLimit(fieldLines).focused($writing)
            }
                .frame(minHeight: fieldMinHeight, alignment: .topLeading)
                .padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 6)
                .accessibilityLabel("任务内容").accessibilityIdentifier("newTaskText").disabled(locked || voice.dictating)
                .onChange(of: draft.text) { _, value in updateMenu(value) }
            }
            if hasAttachments { attachmentChips.padding(.bottom, 4) }
            HStack(spacing: 0) {
                // Hands-free, the footer is the recording bar: it has its own cancel and done.
                if let dictation = voice.dictation, voice.handsFree {
                    DictationBar(state: dictation, cancel: { voice.cancel() }, finish: { voice.finish() }, retry: { voice.retry() })
                } else {
                if sceneLayout { plusButton } else { plusMenu }
                if voiceInput { ComposerVoiceToggle(voice: voice, keyboard: { Task { writing = true } }) { name in
                    Image(systemName: name).riffetFont(.barTitle, weight: .regular).foregroundStyle(palette.fg)
                        .frame(width: Self.toolWidth, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
                }.disabled(locked) }
                if holdInFooter {
                    holdBar(height: RiffetMetrics.sendButton).padding(.horizontal, RiffetMetrics.floatingGap).disabled(locked)
                } else {
                // The settings follow the attach button, as on Android; the send button keeps the far edge.
                modelChip
                    .disabled(locked).accessibilityIdentifier("newTaskModel")
                    .accessibilityLabel(String(localized: "模型：\(NativeConfigurationSummary.configuration(catalog: catalog, profileID: draft.profileID, selection: draft.model))", bundle: .riffet))
                    .accessibilityValue(catalogStatus)
                    .riffetAdaptivePicker(isPresented: $modelPanel, modelPanel: true) {
                        if projectless {
                            projectlessOptions.riffetTypeBoundary()
                        } else {
                            NewTaskModelPanel(workbench: workbench, draft: draft, catalog: catalog, agent: agent, loading: loadingCatalog, error: catalogError,
                                              retry: { Task { await loadCatalog(reload: true) } }, assistant: assistant != nil || member != nil,
                                              serverID: activeServerID, sourceLabel: modelSourceLabel,
                                              more: { AnyView(NewTaskOptions(workbench: workbench, draft: draft, catalog: catalog, agent: agent,
                                                  loading: loadingCatalog, error: catalogError, retry: { Task { await loadCatalog(reload: true) } },
                                                  toolDevices: localToolsSupported ? toolDevices.devices : nil,
                                                  toolPlugins: localToolsSupported ? toolDevices.plugins : nil,
                                                  toolServers: localToolsSupported ? workbench.list.servers : [],
                                                  toolLinkedStatus: workbench.list.linkedStatus,
                                                  toolAgents: offersTools,
                                                  allowToolServers: localToolsSupported,
                                                  rememberApproval: assistant == nil && member == nil && activeServerID.isEmpty,
                                                  toolGroups: pickedTools, onPickTools: pickTools, extensions: extensions)) },
                                              close: { modelPanel = false })
                        }
                    }
                    .perfModelPanelProbe(open: openModelPanel, close: { modelPanel = false })
                Spacer(minLength: 4)
                }
                if uploading { ProgressView().controlSize(.small).padding(.trailing, 4) }
                RiffetSendButton(enabled: canStart && !voice.dictating) { Task { await start() } }
                    .accessibilityLabel(sending ? "正在开始" : draft.pendingCreationID == nil ? "开始任务" : "重试创建")
                    .accessibilityIdentifier("startTask")
                }
            }.padding(.leading, Self.toolsLeading).padding(.trailing, Self.toolsTrailing).padding(.bottom, 6)
        }
        // On the new-session page the composer is the raised card over the page, with the floating shadow in light
        // (Android's hero composer under the Riffet style); a member's and the assistant's page keep the card fill.
        .background(sceneLayout ? palette.bgElevated : palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.composerRadius, style: .continuous))
        .riffetFloatingShadow(visible: sceneLayout && scheme == .light)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { voice.hold.composerFrame = $0 }
    }
    /// The text field's room: `minHeight` plus its 16 above and 6 below.
    /// Projectless tasks read the server-wide catalog and use the same model and tool controls.
    private var projectlessOptions: some View {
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

    private var fieldRoom: CGFloat { fieldMinHeight + 22 }
    /// The room less the bar's insets, never thinner than the send button: the one-line field on the new-session page
    /// would leave a 24pt sliver.
    private var holdBarHeight: CGFloat { max(RiffetMetrics.sendButton, fieldRoom - Self.holdInset - (Self.holdInset - Self.sendInset)) }
    /// Whatever the bar's height, the card keeps its keyboard-mode height and the bar's top inset equals its gap above the send button.
    private var holdTop: CGFloat { (fieldRoom - holdBarHeight + Self.sendInset) / 2 }
    /// The new-session page starts at one line (mobile.md §9.13); a member's page at two, the assistant's at four.
    private var fieldLines: ClosedRange<Int> { sceneLayout ? 1...8 : tight ? 2...6 : 4...14 }
    private var fieldMinHeight: CGFloat { sceneLayout ? RiffetMetrics.hitTarget / 2 : tight ? 44 : 112 }
    /// The footer starts so the plus glyph (17pt, centred in its 40pt slot) sits on the text's left edge; the send
    /// button's circle sits `sendInset` inside its 44pt slot, and the row ends `toolsTrailing` in.
    private static let toolWidth: CGFloat = 40
    private static let toolsLeading: CGFloat = RiffetMetrics.groupInset - (toolWidth - 17) / 2
    private static let toolsTrailing: CGFloat = 4
    private static let sendInset: CGFloat = (RiffetMetrics.hitTarget - RiffetMetrics.sendButton) / 2
    private static let sendEdge: CGFloat = toolsTrailing + sendInset
    private static let holdInset: CGFloat = 12
    private func holdBar(height: CGFloat) -> some View {
        ComposerHoldBar(voice: voice, draft: draft, host: workbench.host, hasContent: !draft.text.isEmpty || hasAttachments,
                        height: height, unfocus: { writing = false })
    }
    /// One line above the card: the directory.
    private var slot: some View {
        ZStack(alignment: padLayout.isTablet ? .center : .leading) {
            if assistant == nil, !setupShown { projectLine.transition(.opacity) }
        }
        .frame(maxWidth: .infinity, minHeight: RiffetMetrics.hitTarget, alignment: padLayout.isTablet ? .center : .leading)
    }
    private var projectLine: some View {
        HStack(spacing: 4) {
            if let activeServer, !homeServerOptions.isEmpty {
                Button { writing = false; servers = true } label: {
                    HStack(spacing: 5) {
                        Image(systemName: activeServer.isSelf ? "laptopcomputer" : "server.rack")
                            .riffetFont(.caption, weight: .regular)
                            .foregroundStyle(palette.fg3)
                        Text(activeServer.name)
                            .riffetFont(.label, weight: .medium)
                            .foregroundStyle(palette.fg2)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: 148, alignment: .leading)
                    .padding(.horizontal, RiffetMetrics.terminalInset).frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
                .riffetAdaptivePicker(isPresented: $servers) {
                    ServerPickerSheet(options: homeServerOptions, selectedID: activeServerID) { selectHomeServer($0) }
                }
                .disabled(hasAttachments || locked)
                .accessibilityLabel(String(localized: "服务器", bundle: .riffet))
                .accessibilityIdentifier("newTaskServer")
            }
            if needsRemoteDirectory {
                Button { writing = false; directories = true } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "folder.badge.plus").riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2)
                        Text(String(localized: "选择目录…", bundle: .riffet)).riffetFont(.headline).foregroundStyle(palette.fg).lineLimit(1).layoutPriority(1)
                    }
                    .padding(.horizontal, RiffetMetrics.floatingGap / 2).frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
                .disabled(locked).accessibilityLabel("选择目录").accessibilityIdentifier("newTaskProject")
            } else {
                Button { writing = false; projects = true } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "folder").riffetFont(.label, weight: .regular).foregroundStyle(palette.fg2)
                        Text(project?.name ?? String(localized: "选择项目", bundle: .riffet)).riffetFont(.headline).foregroundStyle(palette.fg).lineLimit(1).layoutPriority(1)
                    }
                    .padding(.horizontal, RiffetMetrics.floatingGap / 2).frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
                }
                .buttonStyle(RiffetDimPressStyle())
                .riffetAdaptivePicker(isPresented: $projects, onDismiss: finishProjectBrowse) { projectChoices }
                .disabled(hasAttachments || locked).accessibilityLabel("项目").accessibilityIdentifier("newTaskProject")
            }
            if !padLayout.isTablet { Spacer(minLength: 8) }
        }.buttonStyle(RiffetDimPressStyle())
    }
    private func selectHomeServer(_ targetID: String) {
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
    private var citesFiles: Bool { assistant == nil && !projectless && agent != AgentID.chat }
    private var citesSessions: Bool { catalog?.capabilities.supportsSessionReferences == true }
    private var slashKey: String { workbench.baseURL.absoluteString + "|" + contextKey }
    private func updateMenu(_ value: String) {
        guard draft.projectID != nil, let token = ComposerMenuToken.detect(in: value),
              token.kind == .slash || citesFiles || citesSessions else {
            if menu != nil { menu = nil }
            return
        }
        if menu != token { menu = token }
    }
    /// The plus menu's entries put the sigil in the draft, which opens the docked menu.
    private func insertTrigger(_ sigil: String) {
        if let last = draft.text.last, !last.isWhitespace { draft.text += " " }
        draft.text += sigil
        writing = true
    }
    @ViewBuilder private var menuDock: some View {
        if let menu, let projectID = project?.id, !setupShown {
            ComposerMenuDock(workbench: workbench,
                             source: ComposerMenuSource(key: slashKey, projectID: projectID),
                             draft: draft, token: menu, allowsFiles: citesFiles, allowsSessions: citesSessions, picked: { writing = true }, slash: $slash)
                .padding(.bottom, 8).transition(.opacity)
        }
    }
    /// The new-session page's chip names the Agent as well as the model; the assistant's keeps the model alone.
    @ViewBuilder private var modelChip: some View {
        let model = NativeConfigurationSummary.shortModel(catalog: catalog, selection: draft.model)
        if sceneLayout {
            RiffetAgentChip(agent: agent, agentName: workbench.agentLabel(agent, serverID: activeServerID), model: model,
                            loading: loadingCatalog, failed: catalogError != nil) { openModelPanel() }
        } else {
            RiffetModelLabel(title: model, icon: .agent(agent), loading: loadingCatalog, failed: catalogError != nil) { openModelPanel() }
        }
    }
    /// The new-session page's `+`: a sheet with the attachments and the terminal entries (mobile.md §9.13).
    private var plusButton: some View {
        Button { writing = false; plusOpen = true } label: {
            Image(systemName: "plus").riffetFont(.barTitle, weight: .regular).foregroundStyle(palette.fg)
                .frame(width: Self.toolWidth, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
        }
        .buttonStyle(RiffetDimPressStyle())
        .disabled(sending || draft.pendingCreationID != nil || plusOffered.isEmpty)
        .accessibilityLabel("添加").accessibilityIdentifier("newTaskPlus")
    }
    private var plusMenu: some View {
        Menu {
            Button("照片", systemImage: "photo") { photos = true }
            Button("文件", systemImage: "doc") { files = true }
            if citesFiles || citesSessions || agent != AgentID.chat {
                Divider()
                if citesFiles || citesSessions { Button(plusCiteTitle, systemImage: "at") { insertTrigger("@") } }
                if agent != AgentID.chat { Button(String(localized: "命令与技能", bundle: .riffet), systemImage: "slash.circle") { insertTrigger("/") } }
            }
            if showsToolsInPlus {
                Divider()
                Button {
                    writing = false
                    toolsSheet = true
                } label: {
                    Label(String(localized: "技能与工具", bundle: .riffet), systemImage: "puzzlepiece.extension")
                    Text(toolsSummaryInPlus)
                }
            }
        } label: {
            Image(systemName: "plus").riffetFont(.barTitle, weight: .regular).foregroundStyle(palette.fg)
                .frame(width: Self.toolWidth, height: RiffetMetrics.hitTarget).contentShape(Rectangle())
        }
        .disabled(project == nil || sending || draft.uploading || draft.pendingCreationID != nil).accessibilityLabel("添加")
    }
    private var attachmentChips: some View {
        @Bindable var draft = draft
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(draft.attachments, id: \.id) { attachment in
                    chip { Text(attachment.name).lineLimit(1) } remove: { draft.attachments.removeAll { $0.id == attachment.id } }
                }
                ForEach(draft.pendingFiles) { file in
                    if projectless {
                        projectlessFileChip(file)
                    } else {
                        PendingAttachmentChip(file: file, draft: draft, workbench: workbench, projectID: project?.id)
                    }
                }
                ForEach(Array(draft.references.enumerated()), id: \.offset) { _, reference in
                    chip {
                        if reference.kind == "session", let id = reference.sessionId {
                            Button { draft.save(); onOpenSession(id) } label: {
                                Label(reference.title ?? id, systemImage: "text.bubble").lineLimit(1)
                                    .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        } else { Text("@\(reference.path)").lineLimit(1) }
                    } remove: { draft.references.removeAll { $0 == reference } }
                }
            }.padding(.horizontal, 12)
        }.disabled(locked)
    }
    private func chip<Content: View>(@ViewBuilder _ content: () -> Content, remove: @escaping () -> Void) -> some View {
        HStack(spacing: 0) {
            content().padding(.leading, 10)
            Button(action: remove) {
                Image(systemName: "xmark.circle.fill").foregroundStyle(palette.fg3)
                    .frame(minWidth: RiffetMetrics.hitTarget, minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
            }
            .accessibilityLabel("移除")
        }
        .riffetFont(.caption).foregroundStyle(palette.fg2)
        .frame(minHeight: RiffetMetrics.hitTarget)
        .background { Capsule().fill(palette.press).frame(height: RiffetMetrics.chipHeight - 4) }
    }
    /// Catalog, draft and recovery notes sit under the card.
    @ViewBuilder private var notes: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let reason = serverUnavailableReason {
                RiffetNotice(kind: .warning, message: activeServer.map { "\($0.name) · \(reason)" } ?? reason, boxed: true)
            }
            if let reason = catalog?.reason, catalog?.available == false { RiffetNotice(kind: .warning, message: reason, boxed: true) }
            if let failure = draft.rejectedCreation {
                ConversationFailureNotice(failure: failure, stateID: "creation-failure")
                    .riffetTypeBoundary()
            } else if let error = draft.error { RiffetNotice(kind: .error, message: error, boxed: true) }
            if draft.pendingCreationID != nil, draft.rejectedCreation == nil {
                RiffetNotice(kind: .info, message: String(localized: "上次提交尚未取得确认。重试会使用同一个请求，不会重新创建任务。", bundle: .riffet),
                             actionTitle: String(localized: "停止跟踪这次提交", bundle: .riffet), action: { if !sending { discardPending = true } }, boxed: true)
            }
        }
        .padding(.top, 8)
    }
    /// 记忆, 规则 and 能力 under the composer, before the assistant has a conversation.
    private var assistantCards: some View {
        HStack(spacing: 10) {
            ForEach([AssistantPage.memory, .rules, .abilities]) { page in
                Button { writing = false; assistantPage = page } label: { toolCard(LocalizedStringKey(page.title), symbol: page.symbol) }
            }
        }.buttonStyle(RiffetDimPressStyle())
    }
    private func toolCard(_ title: LocalizedStringKey, symbol: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: RiffetMetrics.groupRadius, style: .continuous)
        return HStack(spacing: 12) {
            SettingsIcon(symbol: symbol)
            Text(title).riffetFont(.body).foregroundStyle(palette.fg).lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, RiffetMetrics.groupInset).frame(maxWidth: .infinity, minHeight: RiffetMetrics.settingsRowHeight, alignment: .leading)
        .background(palette.bgSubtle, in: shape)
        .contentShape(shape)
    }
    private var catalogStatus: String { loadingCatalog ? String(localized: "正在加载", bundle: .riffet) : catalogError ?? "" }
    private func loadCatalog(reload: Bool = false) async {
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

    private func recoverTaskCreation() {
        PendingTaskRecovery.recover(draft: draft, workbench: workbench, pickedServerID: &pickedServerID)
    }

    private var picked: (Result<[ImportedAttachment], Error>) -> Void {
        guard projectless else { return draft.attachmentReceiver(workbench: workbench, projectID: project?.id) }
        return { result in
            switch result {
            case .success(let files): uploadProjectless(files)
            case .failure(let error):
                if projectless && activeServerID.isEmpty { draft.error = error.riffetMessage }
            }
        }
    }

    private func projectlessFileChip(_ file: ImportedAttachment) -> some View {
        ProjectlessFileChip(
            file: file,
            uploading: uploading,
            onRetry: { uploadProjectless([], retry: file) },
            onRemove: {
                projectlessUpload?.cancel()
                draft.removePending(file.id)
            }
        )
    }

    /// The page owns the in-flight task, and the existing draft owns any staged file after it is saved.
    private func uploadProjectless(_ imports: [ImportedAttachment], retry: ImportedAttachment? = nil) {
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

    private func start() async {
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
            writing = false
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
