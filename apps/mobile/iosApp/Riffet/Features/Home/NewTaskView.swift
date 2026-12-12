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
    /// Sessions running in the page's project, as the scope sheet and the side panel count them; worked out off the
    /// main thread once per list and project.
    @State private var projectRunning = 0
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
    /// The `/` or `@` token being typed: its menu docks above the card, as in a conversation.
    @State private var menu: ComposerMenuToken?
    @State private var slash = ComposerSlashCatalog()
    @State private var importing = false
    @State private var loadedCatalog: NativeBackendCatalogEntry?
    @State private var loadingCatalog = false
    @State private var catalogError: String?
    @State private var sending = false
    @State private var discardPending = false
    @State private var toolDevices = ToolDevices()
    @State private var remembered: (scope: String?, groups: [String])?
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
    /// The left panel (mobile.md §2.7), and what it hands back to open once it has gone.
    @State private var panelOpen = false
    @State private var panelPending: WorkbenchPanel.After?
    @State private var terminalOpen = false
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
    private var homeServerOptions: [HomeServerOption] {
        assistant == nil && member == nil ? workbench.homeServerOptions : []
    }
    private var activeServerID: String {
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
        homeServerOptions.first { $0.id == activeServerID } ?? homeServerOptions.first
    }
    private var activeBackends: [NativeBackendCatalogEntry] {
        activeServerID.isEmpty ? workbench.backends : workbench.backends(for: activeServerID)
    }
    private var serverUnavailableReason: String? {
        activeServer?.usable == false ? activeServer?.reason : nil
    }
    /// The settings the composer's defaults come from: the assistant's own choice stands in for the agent's;
    /// a linked server uses its own read-only defaults (`docs/SERVER-LINKS.md §5`).
    private var settings: AppSettings? {
        if let member { return workbench.memberSettings(member) }
        if assistant != nil { return AssistantKt.assistantSettings(settings: workbench.settings, backends: workbench.backends, member: workbench.teamMembers?.first(where: \.isDefault)) }
        return activeServerID.isEmpty ? workbench.settings : workbench.settings(for: activeServerID)
    }
    private var catalog: NativeBackendCatalogEntry? { loadedCatalog.flatMap { $0.agent == agent ? $0 : nil } }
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
        let offered = restricted ? workbench.memberBackends : workbench.backends
        if let chosen = offered.first(where: { $0.agent == picked }) { return chosen.agent }
        let saved = member?.target?.backendId ?? settings?.defaultAgent
        if restricted && saved == "traex" { return "traex" }
        return saved.flatMap { id in offered.first { $0.agent == id }?.agent }
            ?? offered.first(where: { $0.available && $0.agent != AgentID.chat })?.agent ?? "claude"
    }
    private var project: Project? {
        if let member { return workbench.project(member.projectId) }
        if assistant != nil { return workbench.assistantProject }
        guard let found = workbench.projects.first(where: { $0.id == draft.projectID }) else { return nil }
        if !homeServerOptions.isEmpty, workbench.serverOf(found.id) != activeServerID { return nil }
        return found
    }
    private var needsRemoteDirectory: Bool {
        assistant == nil && member == nil && !activeServerID.isEmpty && project == nil
    }
    /// What a warm CLI is held for: only an Agent that keeps one (Cursor) on the entry server.
    private var prewarmBody: PrewarmBody? {
        guard activeServerID.isEmpty, let project, let catalog, catalog.capabilities.supportsPrewarm?.boolValue == true else { return nil }
        let choice = NativeConfigurationSummary.choice(catalog: catalog, draft: draft, settings: settings)
        return PrewarmBody(projectId: project.id, backendId: AgentID.builtin(agent), backendProfileId: draft.profileID, model: draft.model,
                           mode: choice.mode, approval: choice.approval, agentId: AgentID.builtin(agent) == nil ? agent : nil, claimId: nil)
    }
    private var toolsKey: String { "riffet.ios.\(workbench.baseURL.absoluteString).tool-groups" }
    /// The member whose configured tool groups this composer inherits: an explicit team member, or the
    /// server's default assistant member on the 个人助理 page.
    private var effectiveMember: AgentMember? {
        member ?? (assistant != nil ? workbench.teamMembers?.first(where: \.isDefault) : nil)
    }
    private var isMemberComposer: Bool { effectiveMember != nil || assistant != nil }
    private var memberToolsKey: String {
        if let m = effectiveMember {
            return "\(m.id)\u{0000}\((m.toolGroups ?? []).joined(separator: ","))"
        }
        return assistant != nil ? "assistant" : ""
    }
    private var memberToolsEdited: Bool { isMemberComposer && memberToolPick?.key == memberToolsKey }
    /// The last pick on this device; only the phones/plugins available now are shown and sent.
    private var serversKey: String { toolsKey + ".servers" }
    /// Where linked servers are remembered: the project, or one shared scope for conversations without a project.
    private var serverScope: String? {
        guard let project else { return nil }
        return project.system == "task-workspace" ? ToolGroups.shared.PROJECTLESS_SCOPE : project.id
    }
    private var rememberedTools: [String] {
        if let remembered, remembered.scope == serverScope { return remembered.groups }
        return ToolGroups.shared.picks(groups: ToolGroups.shared.decode(raw: UserDefaults.standard.string(forKey: toolsKey))
            + ToolGroups.shared.decodeServers(raw: AppStateDefaults.store.string(forKey: serversKey), scope: serverScope))
    }
    private var rawTools: [String] {
        if isMemberComposer {
            if let pick = memberToolPick, pick.key == memberToolsKey { return pick.groups }
            return ToolGroups.shared.picks(groups: effectiveMember?.toolGroups)
        }
        return rememberedTools
    }
    private var offersTools: Bool { agent != AgentID.chat && catalog?.capabilities.supportsRiffetTools == true }
    private var localToolsSupported: Bool { activeServerID.isEmpty && offersTools }
    private var callsOffered: Bool { offersTools }
    private var allowServers: Bool { localToolsSupported }
    private var pickedTools: [String] {
        ToolsPick.offeredPicks(
            devices: localToolsSupported ? toolDevices.devices : nil,
            value: rawTools,
            plugins: localToolsSupported ? toolDevices.plugins : nil,
            servers: allowServers ? workbench.list.servers : [],
            linkedStatus: workbench.list.linkedStatus,
            agents: callsOffered,
            allowServers: allowServers,
            keepSelectedUnavailable: isMemberComposer
        )
    }
    private var phonesShown: Bool {
        offersTools && ToolsPick.offered(
            devices: localToolsSupported ? toolDevices.devices : nil,
            value: isMemberComposer ? pickedTools : [],
            plugins: localToolsSupported ? toolDevices.plugins : nil,
            servers: allowServers ? workbench.list.servers : [],
            linkedStatus: workbench.list.linkedStatus,
            agents: callsOffered,
            allowServers: allowServers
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
        remembered = (serverScope, cleaned)
        UserDefaults.standard.set(ToolGroups.shared.encode(groups: groups), forKey: toolsKey)
        if let scope = serverScope {
            AppStateDefaults.store.set(ToolGroups.shared.encodeServers(raw: AppStateDefaults.store.string(forKey: serversKey), scope: scope, groups: groups), forKey: serversKey)
        }
    }
    private var contextKey: String { "\(activeServerID)|\(agent)|\(draft.profileID ?? "")|\(project?.id ?? "")|\(workbench.list.backendRevision)|\(activeBackends.count)" }
    var body: some View {
        presentedBody
        .focusedSceneValue(\.workbenchSend, canStart && !voice.dictating ? { Task { await start() } } : nil)
        .task {
            // The task draft tracks its unconfirmed submission; a quick chat left by an earlier version is not a task's.
            let task = workbench.drafts.draft("new")
            do {
                if let id = task.pendingCreationID, try workbench.store.pendingCreation(id: id) == nil { task.pendingCreationID = nil }
                if task.pendingCreationID == nil, let open = try workbench.store.pendingCreations().first(where: { $0.body.backendId != .chat }) {
                    task.pendingCreationID = open.id
                }
            } catch { draft.error = error.riffetMessage }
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
        .task(id: RunningKey(list: HeldIdentity(workbench.homeList), project: sceneLayout ? project?.id : nil)) { await countRunning() }
        .onChange(of: draft.projectID) { _, id in
            if !pickedServerID.isEmpty, let id, workbench.serverOf(id) == pickedServerID { pickedServerID = "" }
        }
        .onAppear { prewarm.hold(api: workbench.api, body: prewarmBody); draft.dropBlankText() }
        .onChange(of: prewarmBody) { _, body in prewarm.hold(api: workbench.api, body: body) }
        .onDisappear { prewarm.close(); voice.teardown() }
        .onChange(of: writing) { _, now in
            if now, voice.mode { voice.setMode(false) }
            if !now { draft.dropBlankText() }
        }
        .onChange(of: voice.mode) { _, on in if on { writing = false } }
        .onChange(of: scenePhase) { _, phase in voice.scenePhaseChanged(phase) }
        .onChange(of: project?.id, initial: true) { _, id in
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
            HomePlusSheet(title: place.title ?? String(localized: "新会话", bundle: .riffet), uploading: draft.uploading, offered: plusOffered,
                          terminalServer: activeServer?.name ?? place.server) { pick in
                if pick == .terminal { terminalOpen = true } else { plusPending = pick }
            }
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
        .navigationDestination(isPresented: $terminalOpen) {
            if let project { TerminalPage(workbench: workbench, projectID: project.id).modifier(PushedPageTabBar()) }
        }
        .onChange(of: sheetShown, initial: true) { _, shown in travel.sheetsUp = shown }
        .sheet(isPresented: $files) { DocumentAttachmentPicker { picked($0); files = false } }
        .sheet(isPresented: $photos) { PhotoAttachmentPicker { picked($0); photos = false } }
        .attachmentDrop(enabled: project != nil && !sending && !draft.uploading && draft.pendingCreationID == nil, picked)
        .confirmationDialog("停止跟踪这次提交？", isPresented: $discardPending, titleVisibility: .visible) {
            Button("停止跟踪", role: .destructive) {
                do { if let id = draft.pendingCreationID { try workbench.store.discardPreparedCreation(id: id) }; draft.pendingCreationID = nil }
                catch { draft.error = error.riffetMessage }
            }
        } message: { Text("任务可能已创建，请先查看会话列表") }
    }
    private var projectChoices: some View {
        ProjectSheet(workbench: workbench, selection: project?.id, serverID: homeServerOptions.isEmpty ? nil : activeServerID, onBrowse: { browsing = true }) {
            projects = false; sceneProjects = false
            if let picked = $0 { pickedServerID = ""; draft.projectID = picked.id }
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
        if needsRemoteDirectory {
            return NewSessionPlace(title: String(localized: "添加目录", bundle: .riffet), switchable: true, server: serverName, online: online, serverSwitch: serverSwitch)
        }
        guard project != nil || workbench.list.loaded else {
            return NewSessionPlace(title: nil, switchable: false, server: nil, online: false)
        }
        return NewSessionPlace(title: project?.name ?? String(localized: "选择项目", bundle: .riffet), switchable: true, server: serverName,
                               online: online, running: project == nil ? 0 : projectRunning, serverSwitch: serverSwitch)
    }

    private struct RunningKey: Equatable { let list: HeldIdentity; let project: String? }

    /// The project's group as the session list draws it (worktrees under their origin, no team sessions), counted.
    private func countRunning() async {
        guard sceneLayout, let id = project?.id else { projectRunning = 0; return }
        let list = workbench.homeList
        let count = await Task.detached(priority: .userInitiated) { () -> Int in
            SidebarModelKt.visibleGroups(projects: list.projects, sessions: list.sessions, query: "", showArchived: false)
                .first { $0.project.id == id }?.sessions.filter { SidebarModelKt.isRunningSession(session: $0) }.count ?? 0
        }.value
        // The detached count runs on when the task is cancelled: a slower one for an older list must not land last.
        guard !Task.isCancelled else { return }
        if count != projectRunning { projectRunning = count }
    }

    private func openProjects() {
        guard !hasAttachments, !locked else { return }
        writing = false
        if needsRemoteDirectory || workbench.projects.isEmpty { directories = true } else { sceneProjects = true }
    }

    private var hasNotes: Bool {
        serverUnavailableReason != nil || needsRemoteDirectory || (catalog?.available == false && catalog?.reason != nil)
            || draft.error != nil || draft.pendingCreationID != nil
    }

    private func openServers() {
        guard homeServerOptions.count > 1, !hasAttachments, !locked else { return }
        writing = false
        servers = true
    }

    /// Any sheet of this page is up: a keyboard rising in it is not the page's.
    private var sheetShown: Bool {
        plusOpen || panelOpen || projects || sceneProjects || servers || directories || modelPanel || importing || files || photos || downloadsOpen || downloaded != nil
    }

    private var plusOffered: Set<HomePlusSheet.Pick> {
        var offered: Set<HomePlusSheet.Pick> = []
        if project != nil { offered.formUnion([.photos, .files, .terminal]) }
        if activeServerID.isEmpty { offered.insert(.importTerminal) }
        return offered
    }

    private func runPlusPending() {
        guard let pick = plusPending else { return }
        plusPending = nil
        switch pick {
        case .photos: photos = true
        case .files: files = true
        case .importTerminal: importAll = false; importing = true
        case .terminal: terminalOpen = true
        }
    }

    private func runPanelPending() {
        guard let next = panelPending else { return }
        panelPending = nil
        switch next {
        case .terminalSessions: importAll = true; importing = true
        case .downloads: downloadsOpen = true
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
                if padLayout.isTablet && member == nil {
                    RadialGradient(colors: [palette.accentSoft, palette.bg], center: .center,
                                   startRadius: 0, endRadius: RiffetMetrics.readingWidth / 2)
                        .ignoresSafeArea().allowsHitTesting(false)
                }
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
    private var hasAttachments: Bool { !draft.attachments.isEmpty || !draft.pendingFiles.isEmpty || !draft.references.isEmpty }
    private var canStart: Bool {
        !sending && serverUnavailableReason == nil && (draft.pendingCreationID != nil || (draft.canSend && project != nil && !loadingCatalog && catalog?.available == true))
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
    private var setupShown: Bool { assistant == nil && ConnectedSetupCard.needed(workbench, skipped: setupSkipped) }
    @ViewBuilder private var cardSlot: some View {
        if setupShown {
            ConnectedSetupCard(workbench: workbench, pickProject: { writing = false; if workbench.projects.isEmpty { directories = true } else { projects = true } },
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
                        NewTaskModelPanel(workbench: workbench, draft: draft, catalog: catalog, agent: agent, loading: loadingCatalog, error: catalogError,
                                          retry: { Task { await loadCatalog(reload: true) } }, assistant: assistant != nil || member != nil,
                                          serverID: activeServerID, sourceLabel: modelSourceLabel,
                                          more: { AnyView(NewTaskOptions(workbench: workbench, draft: draft, catalog: catalog, agent: agent,
                                              loading: loadingCatalog, error: catalogError, retry: { Task { await loadCatalog(reload: true) } },
                                              toolDevices: localToolsSupported ? toolDevices.devices : nil,
                                              toolPlugins: localToolsSupported ? toolDevices.plugins : nil,
                                              toolServers: allowServers ? workbench.list.servers : [],
                                              toolLinkedStatus: workbench.list.linkedStatus,
                                              toolAgents: callsOffered,
                                              allowToolServers: allowServers,
                                              rememberApproval: assistant == nil && member == nil && activeServerID.isEmpty,
                                              toolGroups: pickedTools, onPickTools: pickTools, extensions: extensions)) },
                                          close: { modelPanel = false })
                    }
                Spacer(minLength: 4)
                }
                if draft.uploading { ProgressView().controlSize(.small).padding(.trailing, 4) }
                RiffetSendButton(enabled: canStart && !voice.dictating) { Task { await start() } }
                    .accessibilityLabel(sending ? "正在开始" : draft.pendingCreationID == nil ? "开始任务" : "重试创建")
                    .accessibilityIdentifier("startTask")
                }
            }.padding(.leading, Self.toolsLeading).padding(.trailing, Self.toolsTrailing).padding(.bottom, 6)
        }
        // On the new-session page the composer is the raised paper over the mist, with the floating shadow in light
        // (Android's hero composer under the Riffet style); a member's and the assistant's page keep the card fill.
        .background(sceneLayout ? palette.bgElevated : palette.bgSubtle, in: RoundedRectangle(cornerRadius: RiffetMetrics.composerRadius, style: .continuous))
        .riffetFloatingShadow(visible: sceneLayout && scheme == .light)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { voice.hold.composerFrame = $0 }
    }
    /// The text field's room: `minHeight` plus its 16 above and 6 below.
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
        draft.backendName = nil; draft.profileID = nil; draft.model = nil; draft.mode = nil; draft.approval = nil
        if let preferred = HomeServersKt.preferredProjectForServer(projects: workbench.list.projects, sessions: workbench.list.sessions, objectServers: workbench.list.objectServers, serverId: targetID) {
            pickedServerID = ""
            draft.projectID = preferred.id
            return
        }
        pickedServerID = targetID
        draft.projectID = nil
        directories = true
    }
    private var citesFiles: Bool { assistant == nil && agent != AgentID.chat }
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
            if citesFiles { Button("引用项目文件", systemImage: "at") { insertTrigger("@") } }
            if citesSessions {
                Button("引用会话", systemImage: "text.bubble") { insertTrigger("@") }
            }
            Button("命令与技能", systemImage: "slash.circle") { insertTrigger("/") }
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
                    Menu {
                        Button("重试上传") { if let project { Task { await draft.retry(workbench: workbench, projectID: project.id) } } }
                        Button("移除", role: .destructive) { draft.removePending(file.id) }
                    } label: {
                        Text(file.name).lineLimit(1).riffetFont(.caption).foregroundStyle(palette.danger).padding(.horizontal, 10)
                            .frame(minHeight: RiffetMetrics.hitTarget).contentShape(Rectangle())
                            .background { Capsule().fill(palette.press).frame(height: RiffetMetrics.chipHeight - 4) }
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
            if needsRemoteDirectory, let name = activeServer?.name {
                RiffetNotice(kind: .info, message: String(localized: "先在 \(name) 选择一个目录", bundle: .riffet),
                             actionTitle: String(localized: "选择目录", bundle: .riffet), action: { writing = false; directories = true }, boxed: true)
            }
            if let reason = catalog?.reason, catalog?.available == false { RiffetNotice(kind: .warning, message: reason, boxed: true) }
            if let error = draft.error { RiffetNotice(kind: .error, message: error, boxed: true) }
            if draft.pendingCreationID != nil {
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
        if projectID == nil && serverID.isEmpty {
            loadedCatalog = nil; catalogError = nil; loadingCatalog = false
            return
        }
        if !serverID.isEmpty, activeBackends.isEmpty {
            await workbench.loadRemoteConfig(serverID: serverID)
        }
        if draft.profileID == nil, draft.model == nil,
           let savedProfile = settings?.defaultsFor(agent: agent)?.profileId,
           activeBackends.first(where: { $0.agent == agent })?.profiles.contains(where: { $0.id == savedProfile }) == true {
            draft.profileID = savedProfile
            return // The context-key task restarts for the saved provider before loading its catalog.
        }
        let key = contextKey
        if !reload, let cached = workbench.cachedCatalog(agent, profileID: draft.profileID, projectID: projectID, serverID: serverID) {
            if loadedCatalog !== cached { loadedCatalog = cached }
            loadingCatalog = false; catalogError = nil
        } else {
            loadingCatalog = true; catalogError = nil
        }
        do {
            guard let loaded = try await workbench.loadCatalog(agent, profileID: draft.profileID, projectID: projectID, reload: reload, serverID: serverID) else {
                throw ClientFailure(String(localized: "Mac 未返回此 Agent 的模型与配置，请重试读取。", bundle: .riffet))
            }
            guard contextKey == key else { return }
            if draft.profileID == nil, draft.model == nil,
               let savedProfile = settings?.defaultsFor(agent: agent)?.profileId,
               loaded.profiles.contains(where: { $0.id == savedProfile }) {
                draft.profileID = savedProfile; loadingCatalog = false
                return
            }
            loadedCatalog = loaded; loadingCatalog = false
            let choice = NativeConfigurationSummary.choice(catalog: loaded, draft: draft, settings: settings)
            if draft.model != choice.model { draft.model = choice.model }
            if let mode = draft.mode, mode != choice.mode { draft.mode = nil }
            if let approval = draft.approval, approval != choice.approval || approval == settings?.defaultsFor(agent: agent)?.approval { draft.approval = nil }
        } catch is CancellationError {
            if contextKey == key { loadingCatalog = false }
        } catch {
            guard contextKey == key else { return }
            catalogError = error.riffetMessage; loadedCatalog = nil; loadingCatalog = false
        }
    }
    private func picked(_ result: Result<[ImportedAttachment], Error>) {
        switch result {
        case let .success(files): if let project { Task { await draft.add(files: files, workbench: workbench, projectID: project.id) } }
        case let .failure(error): draft.error = error.riffetMessage
        }
    }
    private func start() async {
        guard !sending else { return }
        sending = true; draft.error = nil
        defer { sending = false }
        do {
            let request: PendingSessionCreation
            if let id = draft.pendingCreationID, let saved = try workbench.store.pendingCreation(id: id) {
                request = saved
            } else {
                guard let project, draft.canSend, let catalog, catalog.available else { return }
                let commands = slash.catalog(for: slashKey)
                guard slashSubmission(text: draft.text, catalog: commands, capabilities: catalog.capabilities) != .reject else {
                    draft.error = L10n.shared.errorText(code: "COMMAND_UNAVAILABLE", params: [:], message: "")
                    return
                }
                let choice = NativeConfigurationSummary.choice(catalog: catalog, draft: draft, settings: settings)
                // For a member / assistant composer, omit `toolGroups` unless the user edited them here so
                // the server authoritatively applies the member's configured defaults.
                let submitToolGroups: [String]? = if !phonesShown {
                    nil
                } else if isMemberComposer {
                    memberToolsEdited ? pickedTools : nil
                } else {
                    pickedTools
                }
                request = try workbench.store.prepareMemberCreation(agentMemberId: member?.id, projectId: project.id, prompt: draft.text, attachments: draft.attachments,
                    backendId: AgentID.builtin(agent), backendProfileId: draft.profileID, model: draft.model,
                    mode: choice.mode, approval: choice.approval, context: draft.references, agentId: agent,
                    toolGroups: submitToolGroups,
                    extensionsOff: extensions != nil && !extensionsOff.isEmpty ? extensionsOff : nil)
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
            // Every device opens the assistant's composer on what this one started with.
            if let member, let api = workbench.api {
                if let saved = try? await api.rememberMemberTarget(id: member.id, backendId: agent, profileId: draft.profileID, model: draft.model) {
                    workbench.store.applyTeamMember(member: saved)
                }
            } else if assistant != nil, let api = workbench.api {
                if let saved = try? await api.rememberAssistant(agentId: agent, profileId: draft.profileID, model: draft.model) {
                    workbench.store.applyTeamMember(member: saved)
                }
            }
            onStart(session)
        } catch { draft.error = error.riffetMessage }
    }
}


/// The mark, the line with the card, and what hangs below, in a page at least one viewport tall. The
/// line and the card are centred on their own, so what is below them never moves them; the room
/// above holds the mark, up to 104pt, hidden when under 56pt or while folded away.
struct NewTaskLayout: Layout {
    var minHeight: CGFloat
    var markShown: Bool
    var tablet = false
    private func heights(_ width: CGFloat, _ subviews: Subviews) -> (anchor: CGFloat, below: CGFloat) {
        let proposal = ProposedViewSize(width: width, height: nil)
        return (subviews[1].sizeThatFits(proposal).height, subviews[2].sizeThatFits(proposal).height)
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 0
        let (anchor, below) = heights(width, subviews)
        let top = max(0, (minHeight - anchor) / 2)
        return CGSize(width: width, height: max(minHeight, top + anchor + below))
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (anchor, below) = heights(bounds.width, subviews)
        let top = max(0, (minHeight - anchor) / 2)
        let room = top - 24
        let side = markShown && room >= 56 ? min(104, room) : 0
        let markTop = tablet ? max(0, top - side - RiffetMetrics.groupGap) : (top - side) / 2
        subviews[0].place(at: CGPoint(x: bounds.midX, y: bounds.minY + markTop), anchor: .top,
                          proposal: ProposedViewSize(width: side, height: side))
        subviews[1].place(at: CGPoint(x: bounds.minX, y: bounds.minY + top), anchor: .topLeading,
                          proposal: ProposedViewSize(width: bounds.width, height: anchor))
        subviews[2].place(at: CGPoint(x: bounds.minX, y: bounds.minY + top + anchor), anchor: .topLeading,
                          proposal: ProposedViewSize(width: bounds.width, height: below))
    }
}
