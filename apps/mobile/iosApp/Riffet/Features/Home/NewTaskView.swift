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
    @State var projects = false
    /// The project sheet opened from the new-session page's name (the setup card and the project line own `projects`).
    @State var sceneProjects = false
    /// Sessions running in the page's project, counted once per list and selection.
    @State var projectRunning = 0
    @State var projectIndex = SessionProjectIndex()
    @State var servers = false
    @State var browsing = false
    @State var directories = false
    /// 跳过 on the setup card's project step: the composer returns without a project.
    @State private var setupSkipped = false
    /// The model chip's picker panel.
    @State var modelPanel = false
    @State var files = false
    @State var photos = false
    /// The `/` or `@` token being typed: its menu docks above the card, as in a conversation.
    @State var menu: ComposerMenuToken?
    @State var slash = ComposerSlashCatalog()
    @State var importing = false
    @State var loadedCatalog: (key: String, entry: NativeBackendCatalogEntry)?
    @State var loadingCatalog = false
    @State var catalogError: String?
    var sending: Bool { draft.creating }
    @State private var discardPending = false
    @State var toolDevices = ToolDevices()
    @State private var toolsCache = RememberedToolsCache()
    /// Per-member tool-group override; kept separate from the regular conversation preference.
    @State var memberToolPick: (key: String, groups: [String])?
    /// MCP servers and Skills switched off for this task only; a new one starts with everything on.
    @State var extensionsOff: [String] = []
    /// A warm CLI held for this page's choice while it is open; a send hands it to the new conversation.
    @State var prewarm = PrewarmLease()
    @State private var pageVisible = false
    @Environment(\.phoneHomeTabs) private var phoneTabs
    @FocusState private var writing: Bool
    @State private var voice = ComposerVoice()
    /// The new-session page's fold (mobile.md §9.13): the keyboard's travel.
    @State private var travel = KeyboardTravel()
    /// The composer's `+` sheet, and what it picked that opens a sheet of its own once it has gone.
    @State private var plusOpen = false
    @State var plusPending: HomePlusSheet.Pick?
    /// The 技能与工具 sheet opened directly from `+`.
    @State var toolsSheet = false
    /// The left panel (mobile.md §2.7), and what it hands back to open once it has gone.
    @State private var panelOpen = false
    @State var panelPending: WorkbenchPanel.After?
    @State private var shell = NewSessionShellState()
    @State var downloadsOpen = false
    @State private var downloaded: ImportedAttachment?
    /// The file picked in 下载, previewed once the picker's sheet is gone (two sheets cannot change in one update).
    @State private var downloadedPending: ImportedAttachment?
    /// 终端会话 from the panel lists every project's; the `+` sheet's starts in this one.
    @State var importAll = false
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
    var sceneLayout: Bool { assistant == nil && member == nil && pageContent == nil }
    /// A short landscape window, or the composer at the bottom of a member's page: the input starts at two lines.
    private var tight: Bool { compact || pageContent != nil }
    private var markHidden: Bool { writing || compact }
    /// The quick-chat project, whose sessions are not tasks: a pending creation in it is not this page's.
    /// The assistant keeps its own draft, apart from the task's.
    var draft: MessageDraft {
        if let member { return workbench.drafts.draft("member." + member.id) }
        return assistant == nil ? workbench.drafts.newTask : workbench.drafts.draft("assistant")
    }
    private var mergedTabs: RiffetHomeTabs? {
        sceneLayout || (member != nil && pageContent != nil) ? phoneTabs : nil
    }
    // The draft already persists its target. An empty value is an explicit projectless choice;
    // nil is the initial state before the user has chosen a target. Only real project IDs reach APIs.
    var projectless: Bool { sceneLayout && draft.projectID == "" }
    var canAttach: Bool { project != nil || (projectless && activeServerID.isEmpty) }
    var uploading: Bool { draft.uploading }
    var homeServerOptions: [HomeServerOption] {
        assistant == nil && member == nil ? workbench.homeServerOptions : []
    }
    var activeServerID: String {
        if projectless || (sceneLayout && draft.projectID == nil) {
            return workbench.drafts.newTaskServer
        }
        guard !homeServerOptions.isEmpty else { return "" }
        if let id = draft.projectID, let found = workbench.projects.first(where: { $0.id == id }) {
            return workbench.serverOf(found.id)
        }
        return ""
    }
    var activeServer: HomeServerOption? {
        homeServerOptions.first { $0.id == activeServerID }
    }
    var activeBackends: [NativeBackendCatalogEntry] {
        let backends = activeServerID.isEmpty ? workbench.backends : workbench.backends(for: activeServerID)
        return projectless ? backends.filter { $0.agent != AgentID.chat } : backends
    }
    var serverUnavailableReason: String? {
        if !activeServerID.isEmpty && activeServer == nil { return String(localized: "未连接服务器", bundle: .riffet) }
        return activeServer?.usable == false ? activeServer?.reason : nil
    }
    /// The settings the composer's defaults come from: the assistant's own choice stands in for the agent's;
    /// a linked server uses its own read-only defaults (`docs/SERVER-LINKS.md §5`).
    var settings: AppSettings? {
        if let member { return workbench.memberSettings(member) }
        if assistant != nil { return AssistantKt.assistantSettings(settings: workbench.settings, backends: workbench.backends, member: nil) }
        return activeServerID.isEmpty ? workbench.settings : workbench.settings(for: activeServerID)
    }
    var catalog: NativeBackendCatalogEntry? {
        guard let loadedCatalog, loadedCatalog.key == contextKey else { return nil }
        return loadedCatalog.entry
    }
    /// The Agent's wire id: built in or a plugin's (docs/design/plugin-clients.md §5.2).
    var agent: String {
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
    var project: Project? {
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
    var isMemberComposer: Bool { effectiveMember != nil || assistant != nil }
    private var memberToolsKey: String {
        if let m = effectiveMember {
            return "\(m.id)\u{0000}\((m.toolGroups ?? []).joined(separator: ","))"
        }
        return assistant != nil ? "assistant" : ""
    }
    var memberToolsEdited: Bool { isMemberComposer && memberToolPick?.key == memberToolsKey }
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
    var offersTools: Bool { agent != AgentID.chat && catalog?.capabilities.supportsRiffetTools == true }
    var localToolsSupported: Bool { activeServerID.isEmpty && offersTools }
    var pickedTools: [String] {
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
    var extensions: ExtensionsPick? {
        ExtensionsPick.make(workbench: workbench, allowed: project != nil, capabilities: catalog?.capabilities, agent: agent,
                            profileId: draft.profileID, projectId: project?.id, off: extensionsOff,
                            onChange: { extensionsOff = ExtensionsOff.shared.clean(value: $0) })
    }
    private var extensionsKey: String { "\(activeServerID)|\(agent)|\(draft.profileID ?? "")|\(project?.id ?? "")" }
    func pickTools(_ groups: [String]) {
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
    var contextKey: String { "\(activeServerID)|\(projectless)|\(agent)|\(draft.profileID ?? "")|\(project?.id ?? "")|\(workbench.list.backendRevision)|\(activeBackends.count)" }
    func beginWriting() { writing = true }
    func endWriting() { writing = false }
    func openPendingApproval(_ approval: PendingApproval) { appModel.pendingApproval = approval }
    var body: some View {
        presentedBody
        .focusedSceneValue(\.workbenchSend, canStart && !voice.dictating ? { Task { await start() } } : nil)
        .task {
            if draft.backendName == nil { draft.backendName = agent }
            // Project and model are choices the user makes before opening the keyboard.
        }
        .task(id: activeServerID) {
            if !activeServerID.isEmpty { await workbench.loadRemoteConfig(serverID: activeServerID) }
        }
        .task(id: ObjectIdentifier(draft)) {
            if sceneLayout { recoverTaskCreation() }
        }
        .task(id: contextKey) { await loadCatalog() }
        .modifier(ComposerSlashLoader(key: slashKey, draft: draft, token: menu, slash: $slash) {
            guard let api = workbench.apiForServer(activeServerID) else { throw ClientFailure(String(localized: "未连接服务器", bundle: .riffet)) }
            return try await api.agentSlashCatalog(agentId: agent, projectId: project?.id, profileId: draft.profileID, sessionId: nil, global: project == nil)
        })
        .task(id: RunningKey(list: HeldIdentity(workbench.homeListPresentation), project: sceneLayout ? project?.id : nil, serverID: activeServerID)) { await countRunning() }
        .onChange(of: ObjectIdentifier(draft)) { _, _ in
            if sceneLayout {
                menu = nil
                extensionsOff = []
            }
        }
        // Conversation options can update the remembered servers while this page is away.
        .onAppear {
            pageVisible = true
            if scenePhase == .active { prewarm.hold(api: workbench.api, body: prewarmBody) }
            draft.dropBlankText()
            toolsCache = RememberedToolsCache()
        }
        .onChange(of: prewarmBody) { _, body in
            if pageVisible && scenePhase == .active { prewarm.hold(api: workbench.api, body: body) } else { prewarm.close() }
        }
        .onDisappear { pageVisible = false; draft.cancelUploads(); prewarm.close(); voice.teardown() }
        .onChange(of: writing) { _, now in
            if now, voice.mode { voice.setMode(false) }
            if !now { draft.dropBlankText() }
        }
        .onChange(of: voice.mode) { _, on in if on { writing = false } }
        .onChange(of: scenePhase) { _, phase in
            voice.scenePhaseChanged(phase)
            if pageVisible && phase == .active { prewarm.hold(api: workbench.api, body: prewarmBody) } else { prewarm.close() }
        }
        .onChange(of: project?.id, initial: true) { previous, id in
            if previous != id && !sceneLayout { draft.cancelUploads() }
            if assistant != nil, let id, draft.projectID != id { draft.projectID = id }
        }
        .onChange(of: extensionsKey) { _, _ in extensionsOff = [] }
        .readsToolDevices(toolDevices, workbench: workbench, enabled: localToolsSupported)
    }

    private var modelSourceLabel: String? {
        activeServerID.isEmpty ? nil : activeServer.map { String(localized: "来自 \($0.name)", bundle: .riffet) }
    }

    private var presentedBody: some View {
        let draft = draft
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
            ProjectPicker(workbench: workbench, selection: Binding(get: { draft.projectID }, set: { id in
                if sceneLayout { workbench.drafts.selectNewTarget(id, server: activeServerID) }
                else { draft.projectID = id }
            }), serverID: activeServerID, serverName: activeServer?.isSelf == false ? activeServer?.name : nil)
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
                workbench.drafts.selectNewTarget(id, server: workbench.serverOf(id))
            }, after: { panelPending = $0 }, projectLocked: !workbench.drafts.canSelectNewTarget)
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
            Button("停止跟踪", role: .destructive, action: discardTaskCreation)
        } message: { Text("任务可能已创建，请先查看会话列表") }
    }
    /// Any sheet of this page is up: a keyboard rising in it is not the page's.
    private var sheetShown: Bool {
        plusOpen || toolsSheet || panelOpen || projects || sceneProjects || servers || directories || modelPanel || importing || files || photos || downloadsOpen || downloaded != nil
    }

    /// The page's content: the centred composer under the brand mark, or a fresh member's conversations above a bottom composer.
    @ViewBuilder private var pageBody: some View {
        if sceneLayout {
            NewSessionPage(place: place, travel: travel, tablet: padLayout.isTablet, covered: sheetShown, onTitle: openProjects, onServer: openServers,
                           dismissKeyboard: { writing = false }) {
                VStack(alignment: .leading, spacing: 0) {
                    notes.riffetTypeBoundary()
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
                    .riffetHomeDockInsets()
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
                                NewTaskAssistantCards { page in writing = false; assistantPage = page }
                                    .padding(.top, 12).riffetTypeBoundary()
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
    var locked: Bool { sending || draft.pendingCreationID != nil }
    var hasAttachments: Bool { uploading || !draft.attachments.isEmpty || !draft.pendingFiles.isEmpty || !draft.references.isEmpty }
    private var canStart: Bool {
        !sending && serverUnavailableReason == nil && (draft.pendingCreationID != nil || (draft.canSend && !uploading && (project != nil || projectless) && !loadingCatalog && catalog?.available == true))
    }

    /// The setup card stands in the composer's place while there is no Agent or no project (patterns.md §1.5).
    var setupShown: Bool { assistant == nil && !projectless && ConnectedSetupCard.needed(workbench, skipped: setupSkipped) }
    @ViewBuilder private var cardSlot: some View {
        if let mergedTabs {
            RiffetHomeDock(tabs: mergedTabs, writing: writing || voice.handsFree) { cardContent }
        } else {
            cardContent
        }
    }

    @ViewBuilder private var cardContent: some View {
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
        .background(mergedTabs != nil ? Color.clear : (sceneLayout ? palette.bgElevated : palette.bgSubtle), in: RoundedRectangle(cornerRadius: RiffetMetrics.composerRadius, style: .continuous))
        .riffetFloatingShadow(visible: mergedTabs == nil && sceneLayout && scheme == .light)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { voice.hold.composerFrame = $0 }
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
                .disabled(!workbench.drafts.canSelectNewTarget)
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
                .disabled(!workbench.drafts.canSelectNewTarget).accessibilityLabel("选择目录").accessibilityIdentifier("newTaskProject")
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
                .disabled(sceneLayout ? !workbench.drafts.canSelectNewTarget : hasAttachments || locked)
                .accessibilityLabel("项目").accessibilityIdentifier("newTaskProject")
            }
            if !padLayout.isTablet { Spacer(minLength: 8) }
        }.buttonStyle(RiffetDimPressStyle())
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
                    NewTaskChip { Text(attachment.name).lineLimit(1) } remove: { draft.attachments.removeAll { $0.id == attachment.id } }
                }
                ForEach(draft.pendingFiles) { file in
                    if projectless {
                        NewTaskProjectlessFileChip(
                            file: file,
                            uploading: uploading,
                            onRetry: {
                                guard activeServerID.isEmpty else { return }
                                Task { await draft.retry(file, workbench: workbench, projectID: nil) }
                            },
                            onRemove: { draft.removePending(file.id) }
                        )
                    } else {
                        PendingAttachmentChip(file: file, draft: draft, workbench: workbench, projectID: project?.id)
                    }
                }
                ForEach(Array(draft.references.enumerated()), id: \.offset) { _, reference in
                    NewTaskChip {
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
    /// A prepared request exists during the initial send, before there is anything to recover.
    private var creationNote: (kind: RiffetNoticeKind, message: String)? {
        guard !sending else { return nil }
        if let error = draft.error { return (.error, error) }
        if let reason = serverUnavailableReason {
            return (.warning, activeServer.map { "\($0.name) · \(reason)" } ?? reason)
        }
        if draft.pendingCreationID != nil {
            return (.info, String(localized: "结果未确认，重试不会重复创建任务", bundle: .riffet))
        }
        if let reason = catalog?.reason, catalog?.available == false { return (.warning, reason) }
        return nil
    }

    @ViewBuilder private var notes: some View {
        if let note = creationNote {
            let actions: [RiffetNoticeAction] = draft.pendingCreationID == nil ? [] : [
                RiffetNoticeAction(id: "discard", title: String(localized: "停止跟踪", bundle: .riffet)) {
                    if !sending { discardPending = true }
                }
            ]
            Group {
                if let failure = draft.rejectedCreation {
                    ConversationFailureNotice(failure: failure, stateID: "creation-failure", actions: actions)
                } else {
                    RiffetNotice(kind: note.kind, message: note.message, boxed: true, additionalActions: actions)
                }
            }
            .padding(sceneLayout ? .bottom : .top, RiffetMetrics.floatingGap)
        }
    }

    private var catalogStatus: String { loadingCatalog ? String(localized: "正在加载", bundle: .riffet) : catalogError ?? "" }
}
