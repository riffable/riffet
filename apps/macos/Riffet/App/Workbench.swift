import AppKit
import CryptoKit
import Foundation
import RiffetKit

/// The one-level pages that replace the home page or a conversation in the detail column.
enum WorkbenchPage: String, Equatable {
    case assistant, stats, tasks, extensions, plugins, marks, activity

    var title: String {
        switch self {
        case .assistant: String(localized: "团队")
        case .tasks: String(localized: "自动化")
        case .plugins: String(localized: "插件")
        case .extensions: String(localized: "扩展管理")
        case .marks: String(localized: "收藏夹")
        case .stats: String(localized: "数据统计")
        case .activity: String(localized: "活动")
        }
    }

    var symbol: String {
        switch self {
        case .assistant: "person.crop.square"
        case .tasks: "clock"
        case .plugins: "puzzlepiece.extension"
        case .extensions: "wrench.and.screwdriver"
        case .marks: "bookmark"
        case .stats: "chart.bar"
        case .activity: "waveform.path.ecg"
        }
    }

    /// The menu shortcut that opens it (`RiffetCommands`), when it has one.
    var shortcutLabel: String? {
        switch self {
        case .tasks: "⇧⌘J"
        case .extensions: "⇧⌘E"
        case .marks: "⇧⌘L"
        case .stats: "⇧⌘U"
        case .assistant, .activity, .plugins: nil
        }
    }
}

/// A line above the composer for one conversation, such as a saved reply that could not be found.
struct SessionNotice: Equatable {
    let sessionId: String
    let text: String
}

/// The parallel-attempt group whose comparison page covers the detail column.
struct AttemptGroupSelection: Equatable {
    let id: String
    let projectId: String
}

/// The open server's state as SwiftUI sees it: a mirror of `SessionStore` plus what the macOS views
/// derive from it. Nothing here interprets the protocol; projection and grouping are Kotlin's.
@MainActor
@Observable
final class Workbench {
    /// What this workbench is for. `main` is the app's window with the sidebar, the home page and the
    /// global duties (notifications, Spotlight, the remembered conversation). `window` shows one
    /// conversation in its own window, on its own `store` (stream and transcript) and presenter; the
    /// session lists, settings and projects come from the main store, which keeps them polled.
    enum Role { case main, window }

    let role: Role
    /// The conversation a `window` workbench is pinned to; set when it first opens it and kept, so
    /// opening anything else from the window goes to another window.
    @ObservationIgnored private(set) var windowSessionId: String?
    /// Who this window is to the server's terminal lease: two windows with one id would both think
    /// they hold the terminal.
    @ObservationIgnored let terminalClientId: String
    let store: SessionStore
    /// Where the lists, settings and projects are read from and refreshed: the main store.
    private let listStore: SessionStore
    let presenter: TimelinePresenter?
    let host: MacHost
    let baseURL: URL
    /// The server runs on this Mac, so paths can be opened in local apps.
    let local: Bool
    /// Whether a server stands behind this window. A window without one is the same shell (sidebar,
    /// pages, new-session page, local preferences) over an empty store; what needs a server shows
    /// `NeedsServerView`, and nothing reads or writes the network for it (`host.api` is nil).
    let connected: Bool

    /// The address a detached workbench is keyed by in per-server preferences (sidebar view, last home
    /// target, project visits). Those local choices are kept under it; it is never shown or dialled.
    static let detachedURL = URL(string: "riffet://detached")!

    /// The shell of a window with no server.
    static func detached(host: MacHost) -> Workbench {
        Workbench(store: host.installDetached(), host: host, baseURL: detachedURL, local: false, connected: false)
    }

    private(set) var list = SessionListState(projects: [], sessions: [], settings: nil, backendRevision: 0, loading: false, loaded: false, error: nil, unreachable: false, cachedAt: nil, canDeleteSessions: false, workItems: nil, teamMembers: nil, selfServerId: nil, servers: [], linkedStatus: [:], objectServers: [:], localListRevision: 0)
    /// Background-computed list lookups, active/waiting sets, sorted team members and member row states.
    private(set) var listPresentation: SessionListPresentation
    /// The list's backend revision on its own: model catalogs follow it, not every list frame.
    private(set) var backendRevision: Int64 = 0
    /// The list's settings and projects on their own, written only when they change: a session
    /// frame replaces the list many times a minute while a turn runs, and views that only need
    /// these should not follow it.
    private(set) var settings: AppSettings?
    private(set) var projectList: [Project] = []
    @ObservationIgnored private var projectsById: [String: Project] = [:]
    private(set) var servers: [ServerInfo] = []
    private(set) var linkedStatus: [String: LinkedServerStatus] = [:]
    private(set) var teamMembers: [AgentMember]?
    // Everything below that belongs to the open conversation is written together by
    // `apply(_ state:)`, from the store's one atomic `openSession` snapshot: a switch never pairs
    // the new title with the previous conversation's interaction card, queue or status.

    /// The open session. Frames that only move its timestamps are skipped, so the conversation's
    /// views do not re-render for them.
    private(set) var selected: Session?
    /// The conversation last shown here, for a deletion that clears `selected` before it is noticed.
    @ObservationIgnored private var lastShown: (id: String, projectId: String)?
    /// The confirmation being asked for, the conversation whose preview is loading, and a failure to report.
    var deletion: SessionDeletion?
    private(set) var deletionLoading: String?
    var deletionError: String?
    private(set) var timeline: [TimelineItem] = []
    /// The native status without its live output rate (`outputRate` is its own flow, and the
    /// speed label reads it from the presentation).
    private(set) var status: NativeStatus?
    /// The server's control snapshot. Nil until hello or a control frame; the composer then keeps its own rules.
    private(set) var control: SessionControlSnapshot?
    private(set) var blockageActionPending = false
    private(set) var runs: [Run] = []
    private(set) var queued: [Run] = []
    private(set) var uncertain: [Run] = []
    private(set) var working = false
    private(set) var interaction: NativeInteraction?
    private var canStopStartingRun = false
    private(set) var sendState = ComposerSendState(sending: false, interrupting: false, pendingRunIds: [], error: nil, notice: nil)
    private(set) var connection: RiffetConnectionState = RiffetConnectionStateIdle.shared
    private(set) var configurationError: String?
    private(set) var recoveryError: SessionNotice?
    private(set) var context: NativeContext?
    private(set) var history: NativeHistoryState?
    private(set) var loadingHistory = false
    private(set) var historyError: String?
    private(set) var cachedAt: Int64?
    private(set) var subagents: [StoredSubagent] = []

    /// The open conversation once it has assembled: its rows and its status are in, or the wait for
    /// them ran out. Until then the page shows it as one piece arriving rather than part by part.
    /// Written once per conversation, so views may read it freely.
    private(set) var assembledSession: String?
    @ObservationIgnored private var assemblyDeadline: Task<Void, Never>?
    /// The conversation this window just created and opened, until it assembles.
    @ObservationIgnored private var createdSession: String?
    /// How long a switch waits for the conversation to assemble before showing what it has.
    static let assemblyWait: Duration = .milliseconds(400)

    /// The transcript's rows, docks and working line, computed by Kotlin off the main thread.
    private(set) var presentation: TimelinePresentation?
    var grouping: TimelineGrouping? { presentation?.sessionId == selected?.id ? presentation?.grouping : nil }
    /// The docks' state, written only when it changes, so a streamed chunk does not re-render them.
    private(set) var todos: [TodoEntry] = []
    private(set) var goal: SessionGoal?
    /// Background shells and subagents of the open conversation, as the presenter lists them
    /// (running first), written only when they change.
    private(set) var jobs: [NativeJob] = []
    private(set) var subagentEntries: [SubagentEntry] = []
    /// The files the conversation's tools wrote, newest first (paths as written, see `TimelinePresentation.outputs`).
    private(set) var outputs: [SessionOutput] = []
    /// Subagents still running while the main agent is idle; the stop button and the composer's hint.
    private(set) var backgroundSubagents = 0
    /// Bumped by the transcript's background line; the toolbar's session info opens on each change.
    var sessionInfoRequests = 0
    /// Compaction and background tasks above the composer; invisible when the server reports no activity.
    private(set) var dock = ActivityDock(compacting: false, background: 0, tasks: [])
    private(set) var stoppingActivities: Set<String> = []
    /// The conversation the docks above describe, and what each recently left one last showed: a
    /// switch shows the new conversation's last docks while the presenter catches up, never the
    /// previous conversation's, and never an empty frame between two conversations that have docks.
    @ObservationIgnored private var docksSessionId: String?
    @ObservationIgnored private var recentDocks: [String: SessionDocks] = [:]
    @ObservationIgnored private var recentDocksOrder: [String] = []

    /// The sidebar's rows, filters and message search.
    let sidebar = WorkbenchSidebar()
    /// The side panel's state per conversation, remembered across launches.
    let panels = InspectorPanels()
    /// The order and visibility of the side panel's views, on this Mac for this server.
    let sidebarViewPrefs: SidebarViewPrefs
    /// Plugin commands in flight: their input form, the confirmation of a task and the message they end with.
    let pluginCommands = PluginCommandRunner()
    /// A task the reader should see in its view, as a command that started it asked: the view shows it once.
    var taskFocus: TaskFocus?
    /// The project terminal docked below the conversation.
    let terminalDock = TerminalDock()
    /// Automatic call split pane lifecycle, live `/calls` polling, and transient `/` query cards.
    let callSplit = CallSplitController()
    /// Updated by `WorkbenchView` geometry so clicking a call row opens split when wide enough or falls back full-page.
    @ObservationIgnored var canOpenCallSplit = true
    /// Model catalogs and `/` menus read so far.
    let catalogs: CatalogCache
    /// The pages' models, kept across visits.
    @ObservationIgnored private(set) lazy var pageModels = PageModels(workbench: self)
    /// Unified inbox (`ask_user` questions, notices, plugin approvals), mirrored from the shared stores.
    let inbox: InboxController
    /// The project the extensions page opens scoped to once, cleared on load.
    var extensionsFocusProjectId: String?
    /// One clock for every relative time on screen, instead of a timer per row.
    private(set) var minute = Date()
    private var clock: Timer?

    /// 个人资料 of this server's owner; nil until the first read, or when the server predates it.
    private(set) var owner: OwnerInfo?
    /// The next healthy list frame re-reads the owner: set at start and whenever the list failed or went offline.
    @ObservationIgnored private var ownerStale = true
    @ObservationIgnored private var activation: NSObjectProtocol?

    /// The new-conversation page is showing instead of a transcript.
    var showingHome = true {
        didSet {
            if showingHome != oldValue { sidebar.openSessionChanged() }
        }
    }
    /// A one-level page (statistics, tasks, extensions) covers both the home page and a transcript.
    var page: WorkbenchPage? {
        didSet {
            guard page != oldValue else { return }
            if role == .window, let requested = page {
                // A conversation window has no pages; they open in the main window.
                page = nil
                showInMain { $0.page = requested }
                return
            }
            navigationIntent += 1
            if page != nil { exitInspectorMaximized() }
            sidebar.openSessionChanged()
        }
    }
    /// The team member whose new-conversation page `page == .assistant` shows.
    var memberPageId: String?
    /// The statistics page, kept as a flag for the callers that only know that page.
    var showingStats: Bool {
        get { page == .stats }
        set { if newValue { page = .stats } else if page == .stats { page = nil } }
    }
    var pendingHomeCreation: PendingSessionCreation?
    var creatingHomeSession = false
    var homeCreationError: FailureDisplay?
    private(set) var supportsProjectlessTasks = false
    /// The server saves project text files (`PUT /api/projects/:id/file`).
    private(set) var supportsFileWrite = false
    private var serverFeaturesLoaded = false
    private var homeTaskSelectionKey: String { "riffet.home-target|\(baseURL.absoluteString)" }
    private var homeTaskSelection: String?

    var homeProjectId: String? {
        didSet {
            guard homeProjectId != oldValue else { return }
            if homeProjectId == nil || project(homeProjectId)?.isSystemProject == false {
                homeTaskSelection = homeProjectId ?? "__projectless__"
                AppStateDefaults.set(homeTaskSelection, forKey: homeTaskSelectionKey)
                if let id = homeProjectId { visitProject(id) }
                if showingHome { loadReferences(sessionId: nil, projectId: homeProjectId) }
            }
            sidebar.selectedProjectChanged()
            guard showingHome else { return }
            terminalDock.hide()
            exitInspectorMaximized()
        }
    }
    /// Text a system entry hands to the next quick chat composer, consumed once.
    var quickChatPrefill = ""
    private(set) var quickChatPrefillToken = 0
    /// Items of a share the extension could not read; shown beside the composer until that draft is sent or cleared.
    var sharedSkipped = 0
    /// Where the open transcript scrolls next (a search hit, a saved reply).
    var focus: TranscriptFocus?
    /// 会话内查找 of the open conversation (`SessionFind`), and a counter that moves the caret to its field.
    private(set) var find: FindState?
    private(set) var findFocus = 0
    /// The topmost visible row's item key, set by the open transcript.
    @ObservationIgnored var readingKey: () -> String? = { nil }
    @ObservationIgnored private weak var findReturn: NSResponder?
    /// Shown above the composer while its conversation is open, until dismissed.
    var notice: SessionNotice?
    var actionToast: RiffetToast?
    /// The attempt group comparison page, when it covers the detail column.
    var attemptGroupSelection: AttemptGroupSelection? {
        didSet {
            if attemptGroupSelection != oldValue { sidebar.openSessionChanged() }
        }
    }

    /// Files the next message cites, shared by the home and conversation composers like the web's.
    private(set) var references: [PromptContextReference] = [] {
        didSet {
            if !loadingReferences, references != oldValue { saveReferences() }
        }
    }
    @ObservationIgnored private var loadingReferences = false
    private var referencesSessionId: String?
    private var referencesProjectId: String?
    func references(for projectId: String?) -> [PromptContextReference] {
        referencesProjectId == projectId ? references : []
    }
    /// A file the file panel opens next; `token` repeats a request for the same file.
    private(set) var previewTarget: PreviewTarget?
    /// The open conversation shown as its transcript or as the CLI's own terminal, full page.
    var showsTerminalPage = false {
        didSet { if showsTerminalPage { showsCanvasPage = false; exitInspectorMaximized() } }
    }
    /// The open conversation shown as the canvas plugin's flow in place of its transcript; another conversation opens as its transcript.
    var showsCanvasPage = false {
        didSet { if showsCanvasPage { showsTerminalPage = false; exitInspectorMaximized() } }
    }
    /// The canvas is a plugin: it is offered while the server has it on.
    var canvasAvailable: Bool { plugins.contains { $0.id == "riffet.canvas" && $0.enabled } }
    var showsCanvas: Bool { showsCanvasPage && canvasAvailable && !showingHome && page == nil }
    private var reopeningSessionIds: Set<String> = []
    var reopening: Bool { selected.map { reopeningSessionIds.contains($0.id) } ?? false }
    private var wakeActivity: NSObjectProtocol?

    private let subscriptions = FlowSubscriptions()
    /// Bumped by every navigation, so a lookup started for an earlier one cannot open its result.
    @ObservationIgnored private var navigationIntent = 0
    var creationNavigationIntent: Int { navigationIntent }
    private(set) var backends: [NativeBackendCatalogEntry] = []
    /// The server's plugins, shared with every window: which plugin views the inspector can offer.
    var plugins: [PluginDescriptor] { PluginsStore.shared.items }
    /// What the task providers say each project is (`android`, ...): what a view's `projectType`
    /// condition is judged against. A project is read when a view list first needs it, again after a
    /// minute and when the plugins change; until the answer arrives it has no type.
    private(set) var projectTypes: [String: Set<String>] = [:]
    @ObservationIgnored private var projectTypesRead: [String: Date] = [:]
    @ObservationIgnored private var projectTypesLoading: Set<String> = []
    /// The plugins the project types were read under: another plugin set can recognise other projects.
    @ObservationIgnored private var projectTypesRevision = 0
    @ObservationIgnored private var pendingPanel: (sessionId: String, panel: String)?
    @ObservationIgnored private var pendingPanelSerial = 0
    /// The list's first load restores the last open conversation, unless the reader navigated before it.
    @ObservationIgnored private var restoredLastSession = false

    init(store: SessionStore, host: MacHost, baseURL: URL, local: Bool, connected: Bool = true, role: Role = .main, presenter: TimelinePresenter? = nil, listStore: SessionStore? = nil) {
        self.role = role
        self.connected = connected
        terminalClientId = role == .main ? TerminalController.mainClientId : "mac-" + UUID().uuidString.lowercased()
        self.store = store
        let resolvedListStore = listStore ?? store
        self.listStore = resolvedListStore
        self.listPresentation = resolvedListStore.listPresentation.value
        self.presenter = presenter ?? host.presenter
        self.host = host
        inbox = InboxController(host: host)
        self.baseURL = baseURL
        self.local = local
        sidebarViewPrefs = SidebarViewPrefs.shared(for: baseURL)
        catalogs = CatalogCache(host: host, store: store)
        projectVisits = AppStateDefaults.dictionary(forKey: projectVisitsKey) as? [String: Double] ?? [:]
        homeTaskSelection = AppStateDefaults.string(forKey: homeTaskSelectionKey)
        if role == .window { showingHome = false }
        sidebar.workbench = self
        terminalDock.workbench = self
        callSplit.configure(baseURL: baseURL)
        panels.onDrop = { [weak self] key in self?.terminalDock.forget(projectId: key) }
        subscriptions.observe(self.listStore.listPresentation) { [weak self] presentation in
            guard let self else { return }
            if presentation !== self.listPresentation { self.listPresentation = presentation }
        }
        subscriptions.observe(self.listStore.list) { [weak self] list in
            guard let self else { return }
            if list.backendRevision != self.backendRevision {
                self.backendRevision = list.backendRevision
                self.catalogs.backendsChanged(list.backendRevision)
            }
            self.list = list
            if list.settings != self.settings { self.settings = list.settings }
            if list.projects != self.projectList {
                self.projectList = list.projects
                self.projectsById = Dictionary(list.projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            }
            if list.servers != self.servers { self.servers = list.servers }
            // Read each peer's status via O(1) Kotlin lookup instead of bridging `list.linkedStatus` / `list.objectServers`.
            var nextLinkedStatus: [String: LinkedServerStatus] = [:]
            if !list.servers.isEmpty {
                for server in list.servers where !server.isSelf {
                    if let status = list.linkedStatusOf(serverId: server.id) {
                        nextLinkedStatus[server.id] = status
                    }
                }
            }
            if nextLinkedStatus != self.linkedStatus { self.linkedStatus = nextLinkedStatus }
            if list.teamMembers != self.teamMembers { self.teamMembers = list.teamMembers }
            if self.role == .main {
                // Approvals are read on the entry server and every usable linked one, like iOS.
                self.inbox.syncApprovalServers([""] + list.servers.filter { !$0.isSelf && $0.online }.map(\.id))
                NotificationCenterBridge.shared.refreshBadge()
            }
            guard self.role == .main else { return }
            // A server that was late or offline at launch has not told the Agents or its features yet: ask once it answers.
            if self.connected, list.loaded, list.error == nil, !self.backendsLoaded || !self.serverFeaturesLoaded, self.backendReadID == nil {
                Task { await self.loadBackends() }
            }
            if list.error != nil || list.cachedAt != nil {
                self.ownerStale = true
            } else if list.loaded, self.ownerStale {
                self.ownerStale = false
                Task { await self.refreshOwner() }
            }
            self.restoreLastSession()
            self.sidebar.schedule()
            if self.connected { SpotlightIndex.schedule(sessions: list.sessions, projects: list.projects) }
        }
        subscriptions.observe(store.openSession) { [weak self] state in self?.apply(state) }
        subscriptions.observe(self.listStore.removedSessions) { [weak self] ids in self?.sessionsRemoved(ids) }
        subscriptions.observe(store.timeline) { [weak self] items in self?.applyTimeline(items) }
        subscriptions.observe(store.find.state) { [weak self] state in self?.find = state }
        if let presenter = self.presenter {
            subscriptions.observe(presenter.presentation) { [weak self] presentation in
                self?.applyPresentation(presentation)
                self?.noteAssembly()
            }
        }
        Task { await loadBackends() }
        // Notifications and the relative times belong to the main window only.
        guard role == .main else { return }
        subscriptions.observe(store.activity) { activity in
            NotificationCenterBridge.shared.handle(activity)
        }
        inbox.onUpdate = { [weak self] in
            guard let self else { return }
            NotificationCenterBridge.shared.handleInboxUpdate(self.inbox)
        }
        NotificationCenterBridge.shared.handleInboxUpdate(inbox)
        MarksStore.shared.attach(host.marks)
        clock = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.minute = Date() }
        }
        // Another device may have changed the profile while this app was in the background.
        activation = NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { guard let self, !self.ownerStale else { return }; Task { await self.refreshOwner() } }
        }
    }

    func close() {
        backendReadID = nil
        WorkbenchWindows.unregister(self)
        subscriptions.cancelAll()
        inbox.onUpdate = nil
        inbox.close()
        if role == .main { MarksStore.shared.attach(nil) }
        clock?.invalidate()
        if let activation { NotificationCenter.default.removeObserver(activation) }
        pendingPanel = nil
        callSplit.stop()
        terminalDock.stopAllControllers()
        holdWake(false)
        // The page models hold the workbench; letting them go breaks the cycle.
        pageModels = PageModels(workbench: self)
    }

    /// Mirrors the open conversation from `SessionStore.openSession`, one atomic snapshot. Each
    /// property is written only when it changed, so views follow only what they show.
    private func apply(_ state: OpenSessionState) {
        let session = state.selected
        if let session { lastShown = (session.id, session.projectId) }
        let previous = selected
        let switched = session?.id != previous?.id
        if switched {
            actionToast = nil
            configurationError = nil
            if showsCanvasPage { showsCanvasPage = false }
        }
        if switched || (state.status != nil && state.status?.phase != .offline) { recoveryError = nil }
        if let session, let current = selected {
            if !Self.sameForDisplay(current, session) { selected = session }
        } else if switched {
            selected = session
        }
        if switched {
            loadReferences(sessionId: session?.id, projectId: session?.projectId)
            sidebar.openSessionChanged(previous: previous)
            // The transcript and the presenter's output are separate flows that arrive behind the
            // snapshot; take what the store holds now and drop the previous conversation's lists.
            applyTimeline(store.timeline.value)
            applyPresentation(presenter?.presentation.value)
        }

        let subagents = state.subagents
        if !Self.identical(subagents, self.subagents) { self.subagents = subagents }
        if state.status != status { status = state.status }
        if state.control != control { control = state.control }
        if state.blockageActionPending != blockageActionPending { blockageActionPending = state.blockageActionPending }
        if state.runs != runs { runs = state.runs }
        if state.queued != queued { queued = state.queued }
        if state.uncertain != uncertain { uncertain = state.uncertain }
        if state.working != working {
            working = state.working
            holdWake(state.working)
            if role == .main { PerfMonitor.shared.streaming = state.working }
        }
        if state.interaction != interaction { interaction = state.interaction }
        if state.canStopStartingRun != canStopStartingRun { canStopStartingRun = state.canStopStartingRun }
        if state.sendState != sendState { sendState = state.sendState }
        // The store keeps operation failures until acknowledged. Delivery recovery and
        // ongoing blockers have their own rows, independent of this one-shot feedback.
        if let error = state.sendState.error, session != nil {
            actionToast = .error(error)
            store.clearComposerMessages()
        }

        let connection = state.connection
        catalogs.follow(connection)
        if (connection as? NSObject)?.isEqual(self.connection) != true { self.connection = connection }

        if state.context != context { context = state.context }
        if state.history != history { history = state.history }
        if state.loadingHistory != loadingHistory { loadingHistory = state.loadingHistory }
        if state.historyError != historyError { historyError = state.historyError }
        let cachedAt = state.cachedAt?.int64Value
        if cachedAt != self.cachedAt { self.cachedAt = cachedAt }
        if switched { awaitAssembly() } else { noteAssembly() }
    }

    private func awaitAssembly() {
        assemblyDeadline?.cancel()
        assemblyDeadline = nil
        guard let id = selected?.id else { return }
        if createdSession != id { createdSession = nil }
        noteAssembly()
        guard assembledSession != id else { return }
        assemblyDeadline = Task { [weak self] in
            try? await Task.sleep(for: Self.assemblyWait)
            guard !Task.isCancelled, let self, self.selected?.id == id, self.assembledSession != id else { return }
            self.assembledSession = id
        }
    }

    /// The open conversation has assembled once its loaded rows and its status (which places the
    /// notices, the interaction card and the working line) have both arrived. One just created here
    /// has neither notices nor a card yet and works by the list's state, so its first prompt is enough.
    private func noteAssembly() {
        guard let id = selected?.id, assembledSession != id, status != nil || createdSession == id,
              let presentation, presentation.sessionId == id, presentation.loaded else { return }
        assembledSession = id
        createdSession = nil
        assemblyDeadline?.cancel()
        assemblyDeadline = nil
    }

    private func applyTimeline(_ items: [TimelineItem]) {
        if !Self.identical(items, timeline) { timeline = items }
    }

    private func applyPresentation(_ presentation: TimelinePresentation?) {
        if presentation !== self.presentation { self.presentation = presentation }
        let id = selected?.id
        if let presentation, let id, presentation.sessionId == id {
            var docks = SessionDocks(presentation)
            if !presentation.loaded {
                // A frame from before this conversation's history arrived has empty lists: those
                // keep what is on screen (or what it showed when last open) until the loaded frame.
                // Compaction, background tasks, stop requests and the goal (kept on the session) are
                // live and follow at once.
                let held = docksSessionId == id ? openDocks : (recentDocks[id] ?? SessionDocks())
                docks.todos = held.todos
                docks.jobs = held.jobs
                docks.subagents = held.subagents
                docks.outputs = held.outputs
                docks.backgroundSubagents = held.backgroundSubagents
            }
            showDocks(docks, for: id)
        } else if docksSessionId != id {
            // The presenter runs behind the store; until it catches up with this conversation its
            // docks, jobs and subagents belong to the previous one. Show what this conversation
            // showed when it was last open, or nothing; the goal comes from the session itself.
            var docks = id.flatMap { recentDocks[$0] } ?? SessionDocks()
            docks.goal = selected?.goal
            showDocks(docks, for: id)
        }
    }

    /// Writes [docks] as the open conversation's, each property only when it changed, and keeps
    /// the conversation being left for when it is opened again.
    private func showDocks(_ docks: SessionDocks, for id: String?) {
        if let previous = docksSessionId, previous != id { rememberDocks(for: previous) }
        docksSessionId = id
        if docks.todos != todos { todos = docks.todos }
        if docks.goal != goal { goal = docks.goal }
        if docks.jobs != jobs { jobs = docks.jobs }
        if docks.subagents != subagentEntries { subagentEntries = docks.subagents }
        if docks.outputs != outputs { outputs = docks.outputs }
        if docks.backgroundSubagents != backgroundSubagents { backgroundSubagents = docks.backgroundSubagents }
        if docks.dock != dock { dock = docks.dock }
        if docks.stopping != stoppingActivities { stoppingActivities = docks.stopping }
    }

    /// The docks on screen now.
    private var openDocks: SessionDocks {
        SessionDocks(todos: todos, goal: goal, jobs: jobs, subagents: subagentEntries, outputs: outputs, backgroundSubagents: backgroundSubagents, dock: dock, stopping: stoppingActivities)
    }

    private func rememberDocks(for id: String) {
        var docks = openDocks
        docks.stopping = []
        recentDocks[id] = docks
        recentDocksOrder.removeAll { $0 == id }
        recentDocksOrder.append(id)
        if recentDocksOrder.count > Self.recentDocksLimit {
            recentDocks[recentDocksOrder.removeFirst()] = nil
        }
    }

    private static let recentDocksLimit = 24

    /// Whether two lists from Kotlin hold the same instances, without calling `equals` on them.
    private static func identical<T>(_ a: [T], _ b: [T]) -> Bool {
        a.count == b.count && zip(a, b).allSatisfy { ($0 as AnyObject) === ($1 as AnyObject) }
    }

    /// Everything the conversation's views show of a session; timestamps alone do not count.
    private static func sameForDisplay(_ a: Session, _ b: Session) -> Bool {
        a.id == b.id && a.title == b.title && a.displayTitle == b.displayTitle && a.state == b.state && a.tags == b.tags && a.archivedAt == b.archivedAt
            && a.pinnedAt == b.pinnedAt && a.agent == b.agent && a.backendProfileId == b.backendProfileId
            && a.nativeSessionId == b.nativeSessionId && a.terminalId == b.terminalId
            && a.model == b.model && a.mode == b.mode && a.approval == b.approval && a.error == b.error
            && a.configRevision == b.configRevision && a.resumePicker == b.resumePicker && a.projectId == b.projectId
            && a.titleSource == b.titleSource && a.kind == b.kind
    }

    // MARK: Derived

    /// The server-owned project that holds quick chats; it is never listed as an ordinary project.
    var quickChatProject: Project? { projectList.first { $0.isBuiltInQuickChat } }
    /// Every project a reader may pick, archived included, without the server's own projects.
    var listingProjects: [Project] { projectList.filter { !$0.isSystemProject } }

    var projects: [Project] { listingProjects.filter { $0.archivedAt == nil } }

    func project(_ id: String?) -> Project? {
        guard let id else { return nil }
        return projectsById[id]
    }

    /// O(1) session lookup backed by Kotlin's background-computed `SessionListPresentation`.
    func session(id: String) -> Session? {
        if let selected, selected.id == id { return selected }
        if listPresentation.list === list { return listPresentation.sessionById(sessionId: id) }
        return list.sessions.first { $0.id == id }
    }

    /// O(1) linked server id for a project/session/terminal without bridging Kotlin's `objectServers` Map.
    func serverOf(_ objectId: String) -> String {
        list.serverOf(objectId: objectId)
    }

    /// True when [objectId] belongs to a linked peer that is currently offline.
    func isObjectServerAvailable(_ objectId: String?) -> Bool {
        guard let objectId else { return !list.unreachable }
        let serverId = list.serverOf(objectId: objectId)
        guard !serverId.isEmpty else { return !list.unreachable }
        return list.linkedStatusOf(serverId: serverId) != .offline
    }

    var selectedProject: Project? { project(selected?.projectId) }

    /// The quick chat page is open, or a quick chat is the conversation on screen: no project cwd,
    /// terminal, inspector or git.
    var quickChatContext: Bool {
        if showingHome { return project(homeProjectId)?.isBuiltInQuickChat == true }
        return selected?.backendId == .chat
    }
    var homeIsQuickChat: Bool { showingHome && project(homeProjectId)?.isBuiltInQuickChat == true }
    var openSessionIsQuickChat: Bool { !showingHome && selected?.backendId == .chat }

    var currentProjectId: String? {
        if showingHome { return project(homeProjectId)?.isBuiltInQuickChat == true ? nil : homeTaskProjectId }
        return selected?.backendId == .chat ? nil : selected?.projectId
    }
    var currentProject: Project? { project(currentProjectId) }

    var activeSessions: [Session] {
        if listPresentation.list === list { return listPresentation.activeSessions }
        return list.sessions.filter { $0.archivedAt == nil && $0.state.isActive }
    }

    var waitingSessions: [Session] {
        activeSessions.filter { $0.state == .waiting }
    }

    // MARK: Side panel

    /// The key of what the panel holds: the project on screen, or `home` where there is none. The panel
    /// belongs to the project, so it stays across the project's conversations.
    var inspectorKey: String { currentProjectId ?? "home" }

    /// The panel's state for the project on screen.
    var inspector: InspectorPanelState { panels.state(inspectorKey) }

    func inspectorState(of key: String) -> InspectorPanelState { panels.state(key) }

    /// The panel is maximized and nothing takes the area back: a page or the terminal view.
    var inspectorMaximized: Bool {
        let state = inspector
        return state.open && state.maximized && page == nil && !showsTerminalPage
    }

    func setInspector(_ key: String? = nil, _ change: (inout InspectorPanelState) -> Void) {
        panels.update(key ?? inspectorKey, change)
    }

    func setInspectorOpen(_ open: Bool) {
        guard !inspectorUnavailable else { return }
        if open { page = nil }
        setInspector { $0.open = open }
    }

    /// The panel button is lit while the panel shows what it stands for (a view or the new-tab page).
    var inspectorButtonActive: Bool { inspector.open && inspector.tab.terminalId == nil && page == nil }

    /// The panel button's tooltip, the web's.
    var inspectorButtonLabel: LocalizedStringResource {
        if inspectorButtonActive { return "收起侧板 (⌥⌘I)" }
        return "打开侧板 (⌥⌘I)"
    }

    /// The panel button stands for every tab but the terminals (those have ⌃`), as on the web: it
    /// closes a panel showing a view or the new-tab page, and otherwise shows the last of those.
    /// From a page it brings the panel back instead of toggling one that is not on screen.
    func toggleInspector() {
        guard !inspectorUnavailable else { return }
        let state = inspector
        if page == nil, state.open, state.tab.terminalId == nil {
            setInspectorOpen(false)
            return
        }
        let last = state.tab.terminalId == nil && state.tabs.contains(state.tab) ? state.tab : state.tabs.last { $0.terminalId == nil }
        openInspectorTab(last ?? .start)
    }

    /// What a plugin's `when` condition is judged against for the open conversation or project.
    var inspectorFacts: InspectorFacts {
        let project = currentProject
        if let project { noteProjectTypes(project.id) }
        var facts = InspectorFacts(hasProject: project != nil, hasSession: !showingHome && selected != nil)
        if let project {
            facts.projectTypes = projectTypes[project.id] ?? []
            facts.projectSystem = project.system
            // The Changes view is always offered here; a task workspace's repository is not asked about.
            if !project.isTaskWorkspace { facts.capabilities.insert("git") }
        }
        return facts
    }

    /// The side panel's views on offer now, in the reader's order and without the ones they turned off.
    var inspectorViews: [InspectorViewEntry] {
        let offered = InspectorViewRegistry.available(plugins, facts: inspectorFacts)
        // The assistant's directory is not a code checkout: hide Changes (its git history is memory), keep Files for read-only previews.
        let assistant = assistantContext
        return sidebarViewPrefs.ordered(offered, id: \.id).filter { !sidebarViewPrefs.isHidden($0.id) && !(assistant && $0.tab == .changes) }
    }

    /// Every view this Mac can draw whatever the project, in the reader's order and hidden ones included:
    /// what settings lists.
    var configurableInspectorViews: [InspectorViewEntry] {
        sidebarViewPrefs.ordered(InspectorViewRegistry.available(plugins, facts: InspectorFacts(everything: true)), id: \.id)
    }

    /// The tab for a panel ID from outside, such as a link; nil when no such view is on offer.
    func inspectorTab(panel id: String) -> InspectorTab? { inspectorViews.first { $0.id == id }?.tab }

    /// Opens the panel view [panel] of conversation [sessionId], as a link names it. A plugin view is
    /// only on offer once the plugins, the conversation, its project and the project's types are
    /// known, so the request waits for them (a newer one replaces it, and it lapses after a while).
    func showPanel(_ panel: String, session sessionId: String) {
        pendingPanelSerial += 1
        let serial = pendingPanelSerial
        if panel == InspectorTab.changes.id || panel == InspectorTab.files.id {
            pendingPanel = nil
            setInspector(list.sessions.first { $0.id == sessionId }?.projectId ?? inspectorKey) { $0.open = true; $0.tab = InspectorTab(rawValue: panel) }
            return
        }
        pendingPanel = (sessionId, panel)
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(20))
            if self?.pendingPanelSerial == serial { self?.pendingPanel = nil }
        }
        resolvePendingPanel(serial)
    }

    private func resolvePendingPanel(_ serial: Int) {
        guard serial == pendingPanelSerial, let pending = pendingPanel else { return }
        if !showingHome, selected?.id == pending.sessionId, let tab = inspectorTab(panel: pending.panel) {
            pendingPanel = nil
            setInspector { $0.open = true; $0.tab = tab }
            return
        }
        // Re-judged on the next change to anything the offered list is made of.
        withObservationTracking {
            _ = showingHome
            _ = selected?.id
            _ = inspectorViews
        } onChange: { [weak self] in
            Task { @MainActor in self?.resolvePendingPanel(serial) }
        }
    }

    /// Shows [tab] in the panel: its own tab when it has one; otherwise it takes the place of the
    /// new-tab page being shown, or goes last.
    func showInspector(_ tab: InspectorTab) {
        guard !inspectorUnavailable else { return }
        page = nil
        setInspector { $0.open = true; $0.tab = tab }
    }

    /// Opens a tab of the panel, such as a shell's.
    func openInspectorTab(_ tab: InspectorTab) { showInspector(tab) }

    /// Closes [tab] of the panel of [projectId] (the project on screen when nil). Its neighbour shows;
    /// closing the last one closes the panel, which opens on the new-tab page next time.
    /// [shown] is the tabs on screen: a view that is not offered now keeps its place without showing.
    func closeInspectorTab(_ tab: InspectorTab, projectId: String? = nil, among shown: [InspectorTab]? = nil) {
        panels.update(projectId ?? inspectorKey) { state in
            guard let index = state.tabs.firstIndex(of: tab) else { return }
            let visible = shown ?? state.tabs
            let remaining = visible.filter { $0 != tab }
            state.tabs.remove(at: index)
            if remaining.isEmpty {
                state.open = false
                state.tab = state.tabs.first ?? .start
            } else if state.tab == tab {
                state.tab = remaining[min(visible.firstIndex(of: tab) ?? 0, remaining.count - 1)]
            }
        }
    }

    /// Takes away tabs that cannot stay (a shell that ended on its own, another conversation's terminal).
    /// Not the reader closing the last one: the panel stays open, on the new-tab page.
    func dropInspectorTabs(_ tabs: [InspectorTab], projectId: String) {
        guard !tabs.isEmpty else { return }
        panels.update(projectId) { state in
            let before = state.tabs
            state.tabs.removeAll { tabs.contains($0) }
            guard state.tabs != before else { return }
            if state.tabs.isEmpty {
                if state.open { state.tabs = [.start]; state.tab = .start } else { state.tab = .start }
            } else if tabs.contains(state.tab) {
                let at = before.firstIndex(of: state.tab) ?? 0
                state.tab = state.tabs[min(at, state.tabs.count - 1)]
            }
        }
    }

    /// Puts back a tab whose closing failed: where it was, shown if it was, the panel open if it was.
    func restoreInspectorTab(_ tab: InspectorTab, at index: Int?, projectId: String, selected: Bool, open: Bool) {
        panels.update(projectId) { state in
            if !state.tabs.contains(tab) {
                state.tabs.insert(tab, at: min(index ?? state.tabs.count, state.tabs.count))
            }
            if selected { state.tab = tab }
            if open { state.open = true }
        }
    }

    /// Puts the panel back as it was before something opened [removing] in it by itself: that tab
    /// leaves (giving the new-tab page it replaced its place back), and the openness and the shown tab
    /// return. A panel the reader closed since stays closed.
    func restoreInspector(projectId: String, removing tab: InspectorTab?, open: Bool, selected: InspectorTab) {
        panels.update(projectId) { state in
            if let tab, let index = state.tabs.firstIndex(of: tab) {
                if open, selected.isStart, !state.tabs.contains(.start) { state.tabs[index] = .start }
                else { state.tabs.remove(at: index) }
            }
            if !open { state.open = false }
            if state.tabs.contains(selected) { state.tab = selected }
            else if !state.tabs.contains(state.tab) { state.tab = state.tabs.last ?? .start }
        }
    }

    /// Full screen covers the conversation; leaving the project, closing the panel, or opening a page
    /// or the terminal view leaves it again, as on the web.
    func toggleInspectorMaximized() {
        guard page == nil, !inspectorUnavailable else { return }
        if inspectorMaximized {
            exitInspectorMaximized()
        } else {
            showsTerminalPage = false
            setInspector { $0.open = true; $0.maximized = true }
            // The conversation stays laid out under the panel; its composer must not keep the keys.
            if let window = NSApp.keyWindow, window.firstResponder is NSTextView { window.makeFirstResponder(nil) }
        }
    }

    func exitInspectorMaximized(_ key: String? = nil) {
        setInspector(key) { $0.maximized = false }
    }

    // MARK: Navigation

    private var lastSessionKey: String { "riffet.last-session|\(baseURL.absoluteString)" }

    private func restoreLastSession() {
        guard !restoredLastSession, list.loaded else { return }
        restoredLastSession = true
        guard navigationIntent == 0, let id = AppStateDefaults.string(forKey: lastSessionKey), id != "home",
              let session = session(id: id), session.archivedAt == nil else { return }
        open(session)
    }

    /// ⌘1…⌘9: the [index]th conversation the sidebar shows.
    func openSidebarSession(at index: Int) {
        let order = sidebar.visibleOrder
        guard order.indices.contains(index) else { return }
        open(order[index])
    }

    /// The previous or next conversation of the sidebar, wrapping around; from the home page, the first or last.
    func openAdjacentSession(_ step: Int) {
        let order = sidebar.order
        guard !order.isEmpty else { return }
        let current = showingHome ? nil : order.firstIndex { $0.id == selected?.id }
        let index = current.map { (($0 + step) % order.count + order.count) % order.count } ?? (step > 0 ? 0 : order.count - 1)
        open(order[index])
    }

    /// Shows [page], or goes back to what it covers when it is already showing.
    func toggle(page: WorkbenchPage) {
        self.page = self.page == page ? nil : page
    }

    /// Hands [sessionId] to another window when this workbench must not show it: a conversation
    /// already open in its own window stays there, and a conversation window stays on its own
    /// conversation. True when handed over.
    private func redirect(_ sessionId: String, focus: TranscriptFocus? = nil) -> Bool {
        if role == .window, let pinned = windowSessionId, pinned != sessionId {
            WindowRouter.shared.openConversation(sessionId, focus: focus)
            return true
        }
        if role == .main, WorkbenchWindows.focus(sessionId, transcriptFocus: focus) { return true }
        return false
    }

    func open(_ session: Session) {
        visitProject(session.projectId)
        if redirect(session.id) { return }
        navigationIntent += 1
        if selected?.projectId != session.projectId || showingHome {
            exitInspectorMaximized()
        }
        if selected?.id != session.id {
            if showsTerminalPage { showsTerminalPage = false }
            terminalDock.hide()
            terminalDock.dropAgentTabs(keeping: session.terminalId)
        }
        store.select(session: session)
        // Leave Home only after the destination is mirrored: `select` has already written the
        // store, and the flow deliveries arrive a turn later. Reading it now keeps Home from
        // revealing the previous conversation and its interaction card or queue for a frame.
        apply(store.openSession.value)
        if referencesSessionId != session.id { loadReferences(sessionId: session.id, projectId: session.projectId) }
        // Written only when they change: each write re-renders whatever reads it.
        if page != nil { page = nil }
        if attemptGroupSelection != nil { attemptGroupSelection = nil }
        if showingHome { showingHome = false }
        if role == .main {
            AppStateDefaults.set(session.id, forKey: lastSessionKey)
            rememberMemberSession(session)
            callSplit.handleSessionSwitch(to: session.id, in: self)
        }
        NotificationCenterBridge.shared.withdraw(sessionId: session.id)
    }

    @ObservationIgnored private var preloading: (id: String, task: Task<Void, Never>)?

    /// The pointer entered or left [sessionId]'s row: after a moment on it the conversation is read
    /// from this Mac and laid out ahead of a click, so the click opens it like one just visited.
    func hover(sessionId: String, entered: Bool) {
        if let preloading, preloading.id != sessionId || !entered {
            // Leaving another row (its exit can arrive after this row's entry) leaves this one alone.
            guard entered || preloading.id == sessionId else { return }
            preloading.task.cancel()
            store.cancelPreload(sessionId: preloading.id)
            self.preloading = nil
        }
        guard entered, preloading == nil, sessionId != selected?.id else { return }
        let task = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            self?.store.preload(sessionId: sessionId)
        }
        preloading = (sessionId, task)
    }

    func open(sessionId: String, focus: TranscriptFocus? = nil) {
        if redirect(sessionId, focus: focus) { return }
        if let focus { self.focus = focus }
        if let session = list.sessions.first(where: { $0.id == sessionId }) {
            open(session)
            return
        }
        // A link or a search hit can name a conversation the list has not loaded (or has archived).
        // Whatever the reader opened while it loaded wins over it.
        navigationIntent += 1
        let request = RequestContext { self.navigationIntent }
        Task {
            guard let session = try? await host.api?.session(id: sessionId), request.isCurrent else { return }
            open(session)
        }
    }

    /// Opens [sessionId], reading it from the server when the list does not have it. False when the
    /// conversation cannot be read; a window shows that instead of an empty page.
    func openReading(sessionId: String) async -> Bool {
        if role == .window, windowSessionId == nil {
            windowSessionId = sessionId
            WorkbenchWindows.register(self)
        }
        if let session = list.sessions.first(where: { $0.id == sessionId }) {
            open(session)
            return true
        }
        navigationIntent += 1
        let request = RequestContext { self.navigationIntent }
        guard let session = try? await host.api?.session(id: sessionId) else { return false }
        guard request.isCurrent else { return true }
        open(session)
        return true
    }

    /// Runs [action] on the main window's workbench and brings that window forward. A conversation
    /// window has no home page, pages or sidebar; what needs them happens there.
    func showInMain(_ action: (Workbench) -> Void) {
        guard let main = AppModel.shared.workbench, main !== self else { return }
        WindowRouter.shared.showMain()
        action(main)
    }

    func showHome(projectId: String? = nil) {
        if role == .window {
            showInMain { $0.showHome(projectId: projectId) }
            return
        }
        // A member's own directory opens that member's new-conversation page rather than the code-project home.
        if let projectId, project(projectId)?.isAssistant == true {
            if let member = teamMembers?.first(where: { $0.projectId == projectId }) {
                openNewConversationPage(of: member)
                return
            }
        }
        navigationIntent += 1
        terminalDock.hide()
        exitInspectorMaximized()
        if let projectId {
            if project(projectId)?.isAssistant == true { homeProjectId = homeTaskProjectId }
            else if project(projectId)?.isTaskWorkspace == true { selectHomeProject(nil) }
            else { homeProjectId = projectId }
        } else {
            homeProjectId = homeTaskProjectId
        }
        loadReferences(sessionId: nil, projectId: homeProjectId)
        page = nil
        attemptGroupSelection = nil
        showingHome = true
        callSplit.handleSessionSwitch(to: nil, in: self)
        AppStateDefaults.set("home", forKey: lastSessionKey)
    }

    func selectHomeProject(_ id: String?) {
        loadReferences(sessionId: nil, projectId: id)
        homeTaskSelection = id ?? "__projectless__"
        AppStateDefaults.set(homeTaskSelection, forKey: homeTaskSelectionKey)
        homeProjectId = id
        sidebar.selectedProjectChanged()
    }

    /// Opens the quick-chat tab with text supplied by a system entry, or the task composer
    /// when an older server has no quick-chat project.
    func openQuickChat(prefill: String = "", skipped: Int = 0, desktopContext: QuickPromptDesktopContext? = nil) {
        if role == .window {
            showInMain { $0.openQuickChat(prefill: prefill, skipped: skipped, desktopContext: desktopContext) }
            return
        }
        sharedSkipped = skipped
        quickChatPrefill = prefill
        quickChatPrefillToken += 1
        showHome(projectId: quickChatProject?.id)
        let composer = pageModels.composers.model(for: homeDraftKey)
        composer.desktopContext = desktopContext
        composer.focus()
    }

    /// ⌘N: the new-session page, its composer taking the keyboard. No other way onto the page (a click,
    /// launch, a conversation closing) moves the keyboard there.
    func newSessionToWrite() {
        if role == .window {
            showInMain { $0.newSessionToWrite() }
            return
        }
        showHome()
        pageModels.composers.model(for: homeDraftKey).focus()
    }

    func showHomeTab(quickChat: Bool) {
        if quickChat {
            guard let project = quickChatProject else { return }
            showHome(projectId: project.id)
        } else {
            let target = homeTaskProjectId
            // An empty workspace still needs a task tab so the reader can choose a directory.
            homeProjectId = target
            showHome(projectId: target)
        }
    }

    func openAttemptGroup(id: String, projectId: String) {
        if role == .window {
            showInMain { $0.openAttemptGroup(id: id, projectId: projectId) }
            return
        }
        navigationIntent += 1
        terminalDock.hide()
        exitInspectorMaximized()
        page = nil
        showingHome = false
        attemptGroupSelection = AttemptGroupSelection(id: id, projectId: projectId)
    }

    private var projectVisitsKey: String { "riffet.project-visits|\(baseURL.absoluteString)" }
    private var projectVisits: [String: Double] = [:]

    private func visitProject(_ id: String) {
        guard project(id)?.isSystemProject == false else { return }
        // Other conversation windows share these preferences with the main window.
        projectVisits.merge(AppStateDefaults.dictionary(forKey: projectVisitsKey) as? [String: Double] ?? [:], uniquingKeysWith: max)
        projectVisits[id] = Date.now.timeIntervalSince1970
        AppStateDefaults.set(projectVisits, forKey: projectVisitsKey)
    }

    /// Directory selection ignores sidebar grouping and pinning. Worktrees participate on their own.
    var projectsByRecentUse: [Project] {
        var activity = projectVisits
        for session in list.sessions {
            let at = ServerTime.date(session.lastActivityAt ?? session.createdAt)?.timeIntervalSince1970 ?? 0
            activity[session.projectId] = max(activity[session.projectId] ?? 0, at)
        }
        return projects.sorted { a, b in
            let left = activity[a.id] ?? ServerTime.date(a.createdAt)?.timeIntervalSince1970 ?? 0
            let right = activity[b.id] ?? ServerTime.date(b.createdAt)?.timeIntervalSince1970 ?? 0
            return left == right ? a.id < b.id : left > right
        }
    }

    var recentProjectId: String? { projectsByRecentUse.first?.id }
    /// The task target stays independent of the chat tab and of activity arriving in other projects.
    var homeTaskProjectId: String? {
        if let current = homeProjectId, project(current)?.isSystemProject == false { return current }
        if let homeTaskSelection, homeTaskSelection != "__projectless__", projects.contains(where: { $0.id == homeTaskSelection }) { return homeTaskSelection }
        return supportsProjectlessTasks || !serverFeaturesLoaded ? nil : recentProjectId
    }

    var homeDraftKey: String { "new-session|\(baseURL.absoluteString)" }

    /// Full selectors retain effort and other parameters, scoped to the same agent/provider.
    func recentModel(agent: String, profileId: String?) -> String? {
        let defaultProfile = backends.first { $0.agent == agent }?.profiles.first { $0.isDefault?.boolValue == true }?.id ?? "default"
        return list.sessions.filter {
            $0.agentID == agent && ($0.backendProfileId ?? defaultProfile) == (profileId ?? defaultProfile) && $0.model?.isEmpty == false
        }.max {
            (ServerTime.date($0.lastActivityAt ?? $0.createdAt) ?? .distantPast) < (ServerTime.date($1.lastActivityAt ?? $1.createdAt) ?? .distantPast)
        }?.model
    }

    func defaultChatModel(_ catalog: NativeBackendCatalogEntry?) -> String? {
        let models = catalog?.models ?? []
        let configured = settings?.auxiliaryModels?.chat.map { "\(backendWire($0.backendId)):\($0.profileId):\($0.model)" }
        let chats = list.sessions.filter { $0.agentID == AgentDirectory.quickChat && $0.projectId == quickChatProject?.id && $0.model?.isEmpty == false }
        let preferred = configured.map { resolveModelSelection(catalog: models, selection: $0).model }
        let validPreferred = preferred.flatMap { value in models.isEmpty || models.contains { $0.value == value } ? value : nil }
        let latest = chats.filter { session in
            let value = resolveModelSelection(catalog: models, selection: session.model).model
            return validPreferred.map { $0 == value } ?? (models.isEmpty || models.contains { $0.value == value })
        }.max {
            (ServerTime.date($0.lastActivityAt ?? $0.createdAt) ?? .distantPast) < (ServerTime.date($1.lastActivityAt ?? $1.createdAt) ?? .distantPast)
        }
        guard let selection = latest?.model ?? validPreferred ?? catalog?.defaultModel else { return nil }
        let resolved = resolveModelSelection(catalog: models, selection: selection)
        return catalogSelection(catalog: models, model: resolved.model, overrides: resolved.params, preferredParam: nil)
    }

    func refresh() {
        listStore.refresh()
        host.poke()
    }

    // MARK: Conversation terminal

    /// ⌘F: opens find in the shown conversation, or moves to its field when already open.
    func openFind() {
        guard selected != nil, page == nil, !showingHome else { return }
        if find?.open != true {
            findReturn = NSApp.keyWindow?.firstResponder
            store.find.open(readingPos: nil)
        }
        findFocus += 1
    }

    func setFind(query: String) { store.find.setQueryFrom(query: query, readingKey: readingKey()) }
    func findNext() { if find?.open == true { store.find.next() } }
    func findPrevious() { if find?.open == true { store.find.previous() } }
    func closeFind() {
        store.find.close()
        guard let window = NSApp.keyWindow else { return }
        if let back = findReturn as? NSView, back.window === window { window.makeFirstResponder(back); return }
        func composer(_ view: NSView) -> NSView? {
            if view is SubmitTextView { return view }
            for sub in view.subviews { if let found = composer(sub) { return found } }
            return nil
        }
        if let field = window.contentView.flatMap(composer) { window.makeFirstResponder(field) }
    }

    func toggleTerminalPage() {
        guard !showingHome, page == nil, let selected,
              ConversationState(workbench: self, session: selected, catalog: catalogs.cached(for: selected)).supportsTerminal else { return }
        showsTerminalPage.toggle()
    }

    func toggleCanvasPage() {
        guard !showingHome, page == nil, selected != nil, canvasAvailable else { return }
        showsCanvasPage.toggle()
    }

    // MARK: Writes

    @discardableResult
    func send(_ text: String, attachments: [Attachment], interrupt: Bool = false, enqueue: Bool = false, onStored: (() -> Void)? = nil) async -> Bool {
        do {
            let projectId = selected?.projectId
            let sessionId = selected?.id
            let cited = selected?.backendId == .chat || referencesProjectId != projectId ? [] : references
            let (cleanText, activeAgents) = prepareSendMentions(text: text, sessionId: sessionId)
            let transfer: (() -> Void)? = onStored.map { callback in { [self] in
                clearSubmittedReferences(cited, sessionId: sessionId, projectId: projectId)
                callback()
            } }
            let sent: Bool = if !activeAgents.isEmpty {
                try await store.sendMentioning(text: cleanText, attachments: attachments, context: cited, agents: activeAgents, interrupt: interrupt, enqueue: enqueue, onStored: transfer).boolValue
            } else {
                try await (enqueue ? store.enqueue(text: cleanText, attachments: attachments, context: cited, onStored: transfer) : store.send(text: cleanText, attachments: attachments, context: cited, interrupt: interrupt, onStored: transfer)).boolValue
            }
            if sent, onStored == nil { clearSubmittedReferences(cited, sessionId: sessionId, projectId: projectId) }
            return sent
        } catch {
            return false
        }
    }

    @discardableResult
    func steer(_ text: String, attachments: [Attachment], target: NativeTurnTarget) async -> Bool {
        do {
            let projectId = selected?.projectId
            let sessionId = selected?.id
            let cited = selected?.backendId == .chat || referencesProjectId != projectId ? [] : references
            let sent = try await store.steer(text: text, attachments: attachments, context: cited, target: target).boolValue
            if sent { clearSubmittedReferences(cited, sessionId: sessionId, projectId: projectId) }
            return sent
        } catch { return false }
    }

    /// Schedules the message, with its attachments and the cited references, as a later turn of the open conversation.
    struct SendLaterError: LocalizedError {
        static let notConnected = SendLaterError()
        var errorDescription: String? { String(localized: "尚未连接") }
    }

    /// [id] is made once per attempt so a retry is the same request.
    func sendLater(_ text: String, attachments: [Attachment], at date: Date, id: String) async throws {
        guard let api = host.api, let session = selected else { throw SendLaterError.notConnected }
        let cited = session.backendId == .chat || referencesProjectId != session.projectId ? [] : references
        _ = try await api.createFollowUp(sessionId: session.id, prompt: text, at: TimePreset.iso(date), timeZone: TimeZone.current.identifier, attachments: attachments, context: cited, id: id)
        clearSubmittedReferences(cited, sessionId: session.id, projectId: session.projectId)
    }

    /// Starts the CLI again for a conversation whose process is gone (`POST /api/sessions/:id/start`).
    func reopen(_ session: Session, restartBinding: SessionNativeRuntime? = nil) async -> String? {
        guard let api = host.api, !reopeningSessionIds.contains(session.id) else { return nil }
        let opened = store.openSession.value
        guard opened.sessionId == session.id else { return nil }
        let epoch = opened.epoch
        if selected?.id == session.id { recoveryError = nil }
        reopeningSessionIds.insert(session.id)
        defer { reopeningSessionIds.remove(session.id) }
        do {
            let result = if let restartBinding {
                try await api.restartSession(id: session.id, fingerprint: restartBinding.fingerprint, address: restartBinding.address)
            } else {
                try await api.startSession(id: session.id)
            }
            if let updated = result.session { store.applySession(session: updated) }
            let current = store.openSession.value
            if current.epoch == epoch, current.sessionId == session.id { store.retry() }
            return nil
        } catch {
            let message = error.riffetMessage
            let current = store.openSession.value
            if current.epoch == epoch, current.sessionId == session.id, current.status == nil || current.status?.phase == .offline {
                recoveryError = SessionNotice(sessionId: session.id, text: message)
            }
            return message
        }
    }

    /// Keeps the Mac awake while an agent works, like the web's Wake Lock.
    private func holdWake(_ working: Bool) {
        if working, wakeActivity == nil {
            wakeActivity = ProcessInfo.processInfo.beginActivity(options: [.idleSystemSleepDisabled, .userInitiatedAllowingIdleSystemSleep], reason: "Agent 正在工作") // i18n-ignore: power assertion reason, not interface text
        } else if !working, let activity = wakeActivity {
            ProcessInfo.processInfo.endActivity(activity)
            wakeActivity = nil
        }
    }

    // MARK: References and previews

    private struct SavedPromptReference: Codable {
        var path: String
        var line: Int64?
        var kind: String?
        var sessionId: String?
        var fromRunId: String?
        var title: String?
        init(_ reference: PromptContextReference) {
            path = reference.path; line = reference.line?.int64Value; kind = reference.kind
            sessionId = reference.sessionId; fromRunId = reference.fromRunId; title = reference.title
        }
        var value: PromptContextReference {
            PromptContextReference(path: path, line: line.map(KotlinLong.init(value:)), kind: kind, sessionId: sessionId, fromRunId: fromRunId, title: title)
        }
    }

    private struct SavedPromptReferences: Codable {
        var projectId: String?
        var references: [SavedPromptReference]
    }

    private var referencesStorageKey: String {
        referencesStorageKey(sessionId: referencesSessionId)
    }

    private func referencesStorageKey(sessionId: String?) -> String {
        "riffet.references|\(baseURL.absoluteString)|\(sessionId ?? "home")"
    }

    private func clearSubmittedReferences(_ cited: [PromptContextReference], sessions: [SessionReferenceInput] = [], sessionId: String?, projectId: String?) {
        let matches: (PromptContextReference) -> Bool = { ref in
            cited.contains(ref) || (ref.kind == "session" && sessions.contains { $0.sessionId == ref.sessionId && $0.fromRunId == ref.fromRunId })
        }
        if referencesSessionId == sessionId {
            references.removeAll { ($0.kind == "session" || referencesProjectId == projectId) && matches($0) }
        } else {
            let key = referencesStorageKey(sessionId: sessionId)
            guard let data = AppStateDefaults.data(forKey: key),
                  var saved = try? JSONDecoder().decode(SavedPromptReferences.self, from: data) else { return }
            let sameProject = saved.projectId == projectId
            saved.references.removeAll { ($0.kind == "session" || sameProject) && matches($0.value) }
            if let data = try? JSONEncoder().encode(saved) { AppStateDefaults.set(data, forKey: key) }
        }
    }

    private func saveReferences() {
        guard let data = try? JSONEncoder().encode(SavedPromptReferences(projectId: referencesProjectId, references: references.map(SavedPromptReference.init))) else { return }
        AppStateDefaults.set(data, forKey: referencesStorageKey)
    }

    private func loadReferences(sessionId: String?, projectId: String?) {
        referencesSessionId = sessionId
        referencesProjectId = projectId
        let saved = AppStateDefaults.data(forKey: referencesStorageKey)
            .flatMap { try? JSONDecoder().decode(SavedPromptReferences.self, from: $0) }
        let loaded = saved?.references.map(\.value).filter { $0.kind == "session" || saved?.projectId == projectId } ?? []
        loadingReferences = true
        defer { loadingReferences = false }
        if references != loaded { references = loaded }
    }

    func addReference(path: String, line: Int? = nil) {
        guard let projectId = currentProjectId else { return }
        if referencesProjectId != projectId { references = []; referencesProjectId = projectId }
        guard references.count < 20, !references.contains(where: { $0.path == path && $0.line?.intValue == line }) else { return }
        references.append(PromptContextReference(path: path, line: line.map { KotlinLong(value: Int64($0)) }, kind: nil, sessionId: nil, fromRunId: nil, title: nil))
    }

    func addSessionReference(_ session: Session) {
        let projectId = showingHome ? homeProjectId : selected?.projectId
        if referencesProjectId != projectId { references = []; referencesProjectId = projectId }
        guard references.filter({ $0.kind == "session" }).count < 5,
              !references.contains(where: { $0.sessionId == session.id }) else { return }
        references.append(sessionReference(session: session))
    }

    func removeReference(_ reference: PromptContextReference) {
        references.removeAll { $0 == reference }
    }

    /// Opens [path] in the file panel, showing the panel first. [projectId] names the project the
    /// path belongs to when it differs from the panel's project (a called Agent's worktree output);
    /// the panel turns a relative path into an absolute one before reading it.
    func preview(path: String, line: Int? = nil, projectId: String? = nil) {
        previewTarget = PreviewTarget(path: path, line: line, projectId: projectId, token: (previewTarget?.token ?? 0) + 1, at: .now)
        showInspector(.files)
    }

    /// The registered project whose checkout contains an absolute [path], longest cwd first.
    /// Managed worktrees are registered as their own projects, so a called Agent's isolated files
    /// resolve to the worktree project instead of the conversation's origin project.
    func project(owningPath path: String) -> Project? {
        let expanded = (path == "~" || path.hasPrefix("~/")) ? (path as NSString).expandingTildeInPath : path
        guard expanded.hasPrefix("/") else { return nil }
        let standardized = URL(fileURLWithPath: expanded).standardized.path
        let aliases: (String) -> [String] = { root in
            let variants = [root, root.hasPrefix("/private/") ? String(root.dropFirst("/private".count)) : "/private\(root)"]
            return variants.map { URL(fileURLWithPath: $0).standardized.path }
        }
        return projectList
            .flatMap { project in aliases(project.cwd).map { root in (project: project, root: root) } }
            .filter { standardized == $0.root || standardized.hasPrefix($0.root + "/") }
            .sorted { $0.root.count > $1.root.count }
            .first?.project
    }

    var canStop: Bool {
        guard let selected, selected.archivedAt == nil, selected.terminalHold == nil,
              connection is RiffetConnectionStateLive, !sendState.interrupting else { return false }
        if let control {
            return (!sendState.sending || control.stops != nil) &&
                (canStopStartingRun || control.activeTurn?.canStop == true)
        }
        return !sendState.sending && working && status?.phase != .starting &&
            catalogs.cached(for: selected)?.capabilities.supportsInterrupt == true
    }

    func interrupt(sessionID: String) async {
        do {
            try await store.interrupt(sessionId: sessionID)
        } catch is CancellationError {} catch {
            if selected?.id == sessionID { configurationError = error.riffetMessage }
        }
    }

    /// Asks the server to stop a background task. The store marks it stopping at once and takes the mark
    /// back if the request fails; the server's later state is what the row finally shows.
    func stop(activity id: String) async -> Bool {
        (try? await store.stopActivity(activityId: id))?.boolValue ?? false
    }

    func text(of blobRef: String) async -> String? {
        try? await store.activityText(blobRef: blobRef)
    }

    func expand(row key: String) async -> Bool {
        (try? await store.expandRow(key: key))?.boolValue ?? false
    }

    func respond(_ response: NativeInteractionResponse) async -> String? {
        do {
            let result = try await store.respondInteraction(response: response)
            return result.status == .uncertain ? (result.message ?? String(localized: "结果未确认")) : nil
        } catch {
            return error.riffetMessage
        }
    }

    func sendQueuedNow(_ run: Run) async { _ = try? await store.sendQueuedNow(run: run) }
    func cancelRun(_ run: Run) async { _ = try? await store.cancelRun(run: run) }
    func retryRun(_ run: Run) async { _ = try? await store.retryRun(run: run) }
    func checkRun(_ run: Run) async {
        if selected?.id == run.sessionId, let blockage = control?.blockage,
           blockage.operation == "release_input", blockage.target?.runId == run.id, blockage.deadline == nil,
           !blockage.actions.isEmpty, blockage.actions.allSatisfy({ $0.kind == "check-status" && !$0.token.isEmpty }),
           let action = blockage.actions.first {
            await runBlockageAction(action, blockage: blockage, for: run.sessionId)
            return
        }
        guard let result = try? await store.checkRun(run: run), result.canContinue else { return }
        let count = result.queuedRunIds.count
        let title = count == 0 ? String(localized: "继续对话") : String(localized: "继续发送 \(count) 条消息")
        guard DrawnDialog.confirm(title, message: String(localized: "上一条消息是否已执行仍无法确认"), action: title) else { return }
        _ = try? await store.continueRun(run: result.run, queuedRunIds: result.queuedRunIds)
    }

    func takeBack(_ run: Run) async -> QueuedDraft? {
        let request = RequestContext { self.store.openSession.value.epoch }
        let draft: QueuedDraft
        do {
            guard let restored = try await store.takeBackQueued(run: run) else { return nil }
            draft = restored
        } catch {
            if request.isCurrent, selected?.id == run.sessionId { actionToast = .error(error.riffetMessage) }
            return nil
        }
        if referencesSessionId == run.sessionId {
            references = mergeRestoredReferences(current: references, restored: draft.context)
        } else {
            let key = referencesStorageKey(sessionId: run.sessionId)
            let saved = AppStateDefaults.data(forKey: key).flatMap { try? JSONDecoder().decode(SavedPromptReferences.self, from: $0) }
            let merged = mergeRestoredReferences(current: saved?.references.map(\.value) ?? [], restored: draft.context)
            let next = SavedPromptReferences(projectId: saved?.projectId ?? session(id: run.sessionId)?.projectId, references: merged.map(SavedPromptReference.init))
            if let data = try? JSONEncoder().encode(next) { AppStateDefaults.set(data, forKey: key) }
        }
        return draft
    }

    func upload(_ file: PickedFile, projectId: String?, quickChat: Bool = false) async throws -> Attachment {
        if let source = file.source {
            if quickChat, source.size > BudgetsKt.FILE_BUDGET_INLINE_ATTACHMENT_BYTES {
                throw LocalPairing.Failure(message: String(localized: "附件超过 24 MiB"))
            }
            return try await source.upload(to: store, projectID: projectId, name: file.name, mimeType: file.mimeType, progress: file.progress)
        }
        return try await store.uploadAttachment(picked: file, projectId: projectId)
    }

    /// The quick-chat overlay keeps its existing creation path; Home uses the durable outbox below.
    func createSession(projectId: String, prompt: String, attachments: [Attachment], agent: String, profileId: String?, model: String?, mode: String?, approval: String?) async throws -> Session {
        let cited = agent == AgentDirectory.quickChat || referencesProjectId != projectId ? [] : references
        let referenceSessionId = referencesSessionId
        let intent = navigationIntent
        let revision = defaultsRevision
        let session = try await store.createSession(
            projectId: projectId, prompt: prompt, attachments: attachments, backendId: nil,
            backendProfileId: profileId, model: model, mode: mode, approval: approval, context: cited, agentId: agent
        )
        clearSubmittedReferences(cited, sessionId: referenceSessionId, projectId: projectId)
        SessionTabs.model(for: baseURL).launched(session.id)
        if navigationIntent == intent { open(session) }
        if agent != AgentDirectory.quickChat, defaultsRevision == revision, let accepted = session.model ?? model {
            Task {
                guard defaultsRevision == revision else { return }
                await rememberDefaults(agent: agent, profileId: session.backendProfileId ?? profileId, model: accepted)
            }
        }
        return session
    }

    /// The shared outbox owns the frozen request; success may navigate only while its page is still open.
    func createPreparedSession(_ request: PendingSessionCreation, intent: Int, rememberSelection: Bool) async throws -> Session {
        let revision = defaultsRevision
        let session = try await store.createPreparedSession(request: request)
        let body = request.body
        let cited = body.initialMessage?.context ?? []
        let sessions = body.initialMessage?.references ?? []
        clearSubmittedReferences(cited, sessions: sessions, sessionId: nil, projectId: body.projectId)
        SessionTabs.model(for: baseURL).launched(session.id)
        if navigationIntent == intent {
            createdSession = session.id
            open(session)
        }
        if rememberSelection, let agent = body.agentId ?? body.backendId.map(backendWire), agent != AgentDirectory.quickChat, defaultsRevision == revision, let accepted = session.model ?? body.model {
            Task {
                guard defaultsRevision == revision else { return }
                await rememberDefaults(agent: agent, profileId: session.backendProfileId ?? body.backendProfileId, model: accepted)
            }
        }
        return session
    }

    func promoteProject(_ project: Project, name: String) async throws {
        guard host.api != nil else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        _ = try await store.promoteProject(id: project.id, name: name)
        refresh()
    }

    func update(_ session: Session, title: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil, toolGroups: [String]? = nil, extensionsOff: [String]? = nil) async {
        _ = try? await updateThrowing(session, title: title, tags: tags, archived: archived, pinned: pinned, toolGroups: toolGroups, extensionsOff: extensionsOff)
    }

    @discardableResult
    func updateThrowing(_ session: Session, title: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil, toolGroups: [String]? = nil, extensionsOff: [String]? = nil) async throws -> Session {
        let body = SessionUpdate(title: title, tags: tags, archived: archived.map { KotlinBoolean(bool: $0) }, pinned: pinned.map { KotlinBoolean(bool: $0) }, toolGroups: toolGroups, extensionsOff: extensionsOff)
        let updated = try await store.updateSession(id: session.id, body: body)
        // The window's own store has the answer; the main list follows its next poll unless told now.
        if role == .window { listStore.applySession(session: updated) }
        if archived == true, role == .main, selected?.id == session.id { showHome(projectId: session.projectId) }
        return updated
    }

    func reportConfigurationError(_ message: String?, for sessionId: String) {
        if selected?.id == sessionId { configurationError = message }
    }

    // MARK: Terminal conversations (docs/TERMINAL-SESSIONS.md)

    /// Binds the provider conversation to a Riffet one through the main store, which folds it into the list.
    func importExternalSession(_ item: ExternalSession) async throws -> ExternalSessionImport {
        let result = try await listStore.importExternalSession(backendId: item.backendId, backendProfileId: item.backendProfileId, nativeSessionId: item.nativeSessionId)
        if role == .window { store.applySession(session: result.session) }
        return result
    }

    /// Takes a terminal hold back; 409 `TERMINAL_STILL_RUNNING` unless [force].
    func releaseTerminalHold(_ session: Session, force: Bool) async throws {
        let released = try await listStore.releaseTerminalHold(id: session.id, force: force)
        if role == .window { store.applySession(session: released) }
    }

    // MARK: Deleting a conversation

    func requestDeletion(_ session: Session) async {
        guard deletionLoading == nil else { return }
        deletionLoading = session.id
        defer { deletionLoading = nil }
        do {
            let preview = try await listStore.deletionPreview(id: session.id)
            if let blocker = preview.blocker { deletionError = blocker.text }
            else { deletion = SessionDeletion(session: session, preview: preview) }
        } catch {
            if let http = (error as NSError).userInfo["KotlinException"] as? RiffetHttpException, http.status == 410, http.code == "SESSION_DELETED" {
                sessionsRemoved([session.id])
            } else {
                deletionError = error.riffetMessage
            }
        }
    }

    func confirmDeletion(_ request: SessionDeletion) async {
        guard !request.submitting else { return }
        request.submitting = true
        request.error = nil
        defer { request.submitting = false }
        do {
            _ = try await listStore.deleteSession(id: request.session.id, sessionIds: request.preview.sessionIds)
            if deletion === request { deletion = nil }
        } catch {
            let code = ((error as NSError).userInfo["KotlinException"] as? RiffetHttpException)?.code
            if code == "SESSION_DELETE_SCOPE_CHANGED", let fresh = try? await listStore.deletionPreview(id: request.session.id) {
                if let blocker = fresh.blocker { request.error = blocker.text }
                else { request.preview = fresh }
                return
            }
            request.error = error.riffetMessage
        }
    }

    /// Deleted here or on another device: the page, or the window, that shows one of them goes.
    private func sessionsRemoved(_ ids: [String]) {
        let gone = Set(ids)
        callSplit.sessionsRemoved(gone)
        if deletion.map({ gone.contains($0.session.id) }) == true { deletion = nil }
        for id in gone { pageModels.sessionComposers.discard("session.\(id)") }
        if role == .main, let remembered = AppStateDefaults.string(forKey: lastSessionKey), gone.contains(remembered) {
            AppStateDefaults.set("home", forKey: lastSessionKey)
        }
        let shownId = selected?.id ?? lastShown?.id
        guard let shownId, gone.contains(shownId), selected == nil || gone.contains(selected?.id ?? "") else { return }
        switch role {
        case .main:
            // An attempt-group view only leaves when it showed the deleted conversation.
            if attemptGroupSelection == nil, !showingHome || page != nil {
                showHome(projectId: lastShown?.projectId)
            }
        case .window:
            WorkbenchWindows.window(of: self)?.close()
        }
    }

    func openDirectory(_ path: String) async throws -> Project {
        let project = try await store.openDirectory(path: path)
        homeProjectId = project.id
        return project
    }

    func loadOlder() { store.loadOlder() }

    // MARK: Owner (个人资料)

    /// A failed read keeps the last answer. A full read is the server's word, even with a lower revision (a restored
    /// backup, a fresh state directory).
    func refreshOwner() async {
        guard let api = host.api, let info = try? await api.owner() else { return }
        if info != owner { owner = info }
    }

    func setOwnerName(_ name: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.updateOwnerName(name: name))
    }

    func setOwnerAvatar(_ bytes: Data, type: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.uploadOwnerAvatar(bytes: byteArrayFromData(data: bytes), type: type))
    }

    /// The avatar styles the enabled plugins offer; a failed read gives none.
    func ownerAvatarStyles() async -> [OwnerAvatarStyle] {
        guard let api = host.api else { return [] }
        return (try? await api.ownerAvatarStyles()) ?? []
    }

    /// [ink] and [paper] are `#rrggbb` from the current theme.
    func generateOwnerAvatar(style: String, seed: String, ink: String, paper: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.generateOwnerAvatar(style: style, seed: seed, ink: ink, paper: paper))
    }

    func ownerAvatarPreviewUrl(style: String, seed: String, ink: String, paper: String) -> String? {
        host.api?.ownerAvatarPreviewUrl(style: style, seed: seed, ink: ink, paper: paper)
    }

    func removeOwnerAvatar() async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.removeOwnerAvatar())
    }

    func restoreOwnerAvatar(sha256: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.restoreOwnerAvatar(sha256: sha256))
    }

    func deleteOwnerAvatarHistory(sha256: String) async throws {
        guard let api = host.api else { throw SettingsFailure(String(localized: "尚未连接服务器")) }
        applyOwner(try await api.deleteOwnerAvatarHistory(sha256: sha256))
    }

    /// A history picture's absolute URL, loaded through `ImageLoader` like the current one.
    func ownerAvatarUrl(_ avatar: RiffetKit.OwnerAvatar) -> String? {
        host.api?.ownerAvatarUrl(avatar: avatar)
    }

    /// A read that started before a newer change must not overwrite it.
    private func applyOwner(_ info: OwnerInfo) {
        if let current = owner, current.revision > info.revision { return }
        if info != owner { owner = info }
    }

    // MARK: Backends and models

    func loadBackends(recheckMissing: Bool = false) async {
        guard let api = host.api else { return }
        let readID = UUID()
        backendReadID = readID
        defer { if backendReadID == readID { backendReadID = nil } }
        // The directory is shared across windows. An old connection must not overwrite it.
        let request = RequestContext { self.backendReadID == readID && self.host.api === api }
        let health = try? await api.health()
        guard request.isCurrent else { return }
        if let health {
            supportsProjectlessTasks = health.protocol?.features.contains("projectless-tasks") == true
            supportsFileWrite = health.protocol?.features.contains("file-write-v1") == true
            serverFeaturesLoaded = true
        }
        // Written only when they changed: settings re-read them often, and every page follows them.
        // Keep previously loaded backends on a transient read failure so a timeout never empties the
        // list and falsely drops the home page into the missing-Agent setup card.
        do {
            let backends = try await api.backends(recheckMissing: recheckMissing)
            guard request.isCurrent else { return }
            if !backendsLoaded { backendsLoaded = true }
            if backendsReadFailed { backendsReadFailed = false }
            if backends != self.backends { self.backends = backends }
            AgentDirectory.shared.update(backends: backends)
        } catch {
            guard request.isCurrent else { return }
            AppLog.shared.log(tag: "app", message: "backends read failed \(error.localizedDescription)")
            if !backendsReadFailed { backendsReadFailed = true }
        }
    }

    /// The Agents have been read from the server at least once.
    private(set) var backendsLoaded = false
    /// The last read of the Agents failed: what they are is unknown, which is not the same as none.
    private(set) var backendsReadFailed = false
    @ObservationIgnored private var backendReadID: UUID?
    /// An Agent that can run now; quick chat is not one.
    var hasAvailableAgent: Bool { backends.contains { $0.isPickable && $0.available && $0.needsLogin?.boolValue != true } }
    /// Whether the new-session page has a project, or has been told to go without: what the setup
    /// card's last step is. A server with projects is past it.
    var homeProjectChosen: Bool {
        if homeTaskProjectId != nil { return true }
        return supportsProjectlessTasks && (homeTaskSelection == "__projectless__" || projects.contains { !$0.isSystemProject })
    }

    private func noteProjectTypes(_ projectId: String) {
        if projectTypesRevision != PluginsStore.shared.revision {
            projectTypesRevision = PluginsStore.shared.revision
            projectTypesRead.removeAll()
        }
        if let read = projectTypesRead[projectId], Date().timeIntervalSince(read) < 60 { return }
        guard projectTypesLoading.insert(projectId).inserted else { return }
        Task { [weak self] in await self?.loadProjectTypes(projectId) }
    }

    /// A failed read keeps the last answer; the next view list asks again after a minute.
    private func loadProjectTypes(_ projectId: String) async {
        defer { projectTypesLoading.remove(projectId) }
        projectTypesRead[projectId] = Date()
        guard let api = host.api, let response = try? await api.taskActions(projectId: projectId) else { return }
        let types = Set(response.projectTypes)
        if projectTypes[projectId] != types { projectTypes[projectId] = types }
    }

    /// Tags in use on conversations that are not archived, for the tag editor.
    var sessionTags: [String] {
        Array(Set(list.sessions.filter { $0.archivedAt == nil }.flatMap(\.tags))).sorted()
    }

    func updateProject(_ project: Project, name: String? = nil, tags: [String]? = nil, archived: Bool? = nil, pinned: Bool? = nil) async -> String? {
        guard let api = host.api else { return String(localized: "尚未连接服务器") }
        do {
            if name == nil, tags == nil, archived == nil, let pinned {
                _ = try await listStore.setProjectPinned(id: project.id, pinned: pinned)
            } else {
                _ = try await api.updateProject(id: project.id, name: name, tags: tags, archived: archived.map { KotlinBoolean(bool: $0) }, pinned: pinned.map { KotlinBoolean(bool: $0) })
                listStore.refresh()
            }
            return nil
        } catch {
            return error.riffetMessage
        }
    }

    func deleteProject(_ project: Project) async -> String? {
        do {
            try await host.api?.deleteProject(id: project.id)
            if homeProjectId == project.id { homeProjectId = nil }
            if selected?.projectId == project.id { showHome() }
            listStore.refresh()
            return nil
        } catch {
            return error.riffetMessage
        }
    }

    private var runtimeActionPendingSession: String?
    var runtimeActionPending: Bool { runtimeActionPendingSession != nil && runtimeActionPendingSession == selected?.id }

    /// What the session's plugin shows beside its status; the plugin decides visibility and wording.
    var runtimeControl: NativeRuntimeControl? {
        guard connection is RiffetConnectionStateLive, let session = selected, session.archivedAt == nil else { return nil }
        return control?.blockage == nil ? status?.runtimeControl : nil
    }

    /// The store owns request identity, stale-action recovery and the current session guard.
    func runBlockageAction(_ action: SessionBlockageAction, blockage: SessionBlockage, for sessionId: String) async {
        guard selected?.id == sessionId, control?.blockage?.id == blockage.id else { return }
        let request = RequestContext { self.selected?.id }
        do {
            try await store.runBlockageAction(blockage: blockage, action: action)
            guard request.isCurrent else { return }
            configurationError = nil
        } catch {
            guard request.isCurrent else { return }
            configurationError = error.riffetMessage
        }
    }

    func runRuntimeAction(_ action: NativeRuntimeAction, for sessionId: String) async {
        guard selected?.id == sessionId, let control = runtimeControl, !runtimeActionPending, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        runtimeActionPendingSession = sessionId
        defer { if runtimeActionPendingSession == sessionId { runtimeActionPendingSession = nil } }
        do {
            try await api.nativeRuntimeAction(id: sessionId, action: action.id, revision: control.revision)
            guard request.isCurrent else { return }
            configurationError = nil
        } catch {
            guard request.isCurrent else { return }
            configurationError = error.riffetMessage
        }
    }

    func setModel(_ model: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSetModel(id: session.id, model: model)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
            // A quick chat's model belongs to that conversation; its default lives in settings.
            if session.agentID != AgentDirectory.quickChat {
                // The native selection already succeeded; remembering defaults is a separate action.
                await rememberDefaults(agent: session.agentID, profileId: session.backendProfileId, model: updated.model ?? model)
            }
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "模型设置失败：\(error.riffetMessage)")
        }
    }

    /// Continues the open conversation on another provider with one of its models.
    func switchProfile(_ profileId: String, model: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSwitchProfile(id: session.id, backendProfileId: profileId, model: model)
            guard request.isCurrent else { return }
            // Read the new provider's catalogs before the session moves, so the chip does not blink out.
            _ = try? await catalogs.loadCatalog(updated.agentID, profileId: updated.backendProfileId, projectId: updated.projectId)
            await catalogs.loadSessionCatalog(for: updated)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "模型设置失败：\(error.riffetMessage)")
        }
    }

    func rememberDefaults(agent: String, profileId: String? = nil, model: String? = nil, approval: String? = nil, makeDefault: Bool = false) async {
        try? await saveDefaults(agent: agent, profileId: profileId, model: model, approval: approval, makeDefault: makeDefault)
    }

    @ObservationIgnored private var defaultsRevision = 0
    @ObservationIgnored private var defaultsSave: Task<Void, Error>?

    func saveDefaults(agent: String, profileId: String? = nil, model: String? = nil, approval: String? = nil, makeDefault: Bool = false) async throws {
        guard agent != AgentDirectory.quickChat else { return }
        if role == .window, let main = AppModel.shared.workbench, main !== self, main.baseURL == baseURL {
            try await main.saveDefaults(agent: agent, profileId: profileId, model: model, approval: approval, makeDefault: makeDefault)
            return
        }
        defaultsRevision += 1
        let revision = defaultsRevision
        let predecessor = defaultsSave
        let task = Task { @MainActor in
            _ = try? await predecessor?.value
            try await self.writeDefaults(agent: agent, profileId: profileId, model: model, approval: approval, makeDefault: makeDefault)
        }
        defaultsSave = task
        defer { if defaultsRevision == revision { defaultsSave = nil } }
        try await task.value
    }

    private func writeDefaults(agent: String, profileId: String?, model: String?, approval: String?, makeDefault: Bool) async throws {
        var map = agentDefaults(from: store.list.value.settings)
        let previous = map[agent]
        let nextModel: String?
        if let model {
            nextModel = model.isEmpty ? nil : model
        } else {
            nextModel = previous?.model
        }
        let nextApproval: String?
        if let approval {
            nextApproval = approval.isEmpty ? nil : approval
        } else {
            nextApproval = previous?.approval
        }
        map[agent] = NativeBackendDefaults(
            profileId: profileId ?? previous?.profileId,
            model: nextModel,
            mode: previous?.mode,
            approval: nextApproval,
            profileModels: nil
        )
        let patch = SettingsPatch.make(
            defaultAgentId: makeDefault ? agent : nil,
            agentDefaults: map
        )
        try await SettingsStore.save(self, patch)
        // The save is applied to this workbench's own store; a window reads settings from the main one.
        if role == .window { listStore.refresh() }
    }

    func setApproval(_ approval: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSetApproval(id: session.id, approval: approval)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "审批设置失败：\(error.riffetMessage)")
        }
    }

    func setMode(_ mode: String, for sessionId: String) async {
        guard let session = selected, session.id == sessionId, let api = host.api else { return }
        let request = RequestContext { self.selected?.id }
        do {
            let updated = try await api.nativeSetMode(id: session.id, mode: mode)
            guard request.isCurrent else { return }
            configurationError = nil
            store.applySession(session: updated)
        } catch {
            guard request.isCurrent else { return }
            configurationError = String(localized: "模式设置失败：\(error.riffetMessage)")
        }
    }

    /// True when the conversation lives on a linked remote server rather than this entry server.
    func isRemoteSession(_ session: Session) -> Bool { !serverOf(session.id).isEmpty }

    /// True when the project belongs to a linked remote server rather than this entry server.
    func isRemoteProject(_ project: Project?) -> Bool {
        guard let project, !project.isSystemProject else { return false }
        return !serverOf(project.id).isEmpty
    }
}

extension Project {
    /// The server-owned quick-chat project, marked by the contract's `system` field.
    var isBuiltInQuickChat: Bool { system == "quick-chat" }
    var isTaskWorkspace: Bool { system == "task-workspace" }
    /// The personal assistant's project: its one conversation is not a project's session.
    var isAssistant: Bool { system == "assistant" }
    var isSystemProject: Bool { isBuiltInQuickChat || isTaskWorkspace || isAssistant }
}

/// What an async request was started for. Its result is dropped once the task is cancelled or
/// any part of that context has moved on: another conversation, a reconnect, new backends.
@MainActor
struct RequestContext {
    private let unchanged: @MainActor () -> Bool

    init<Key: Equatable>(_ key: @escaping @MainActor () -> Key) {
        let start = key()
        unchanged = { key() == start }
    }

    var isCurrent: Bool { !Task.isCancelled && unchanged() }
}

struct PreviewTarget: Equatable {
    let path: String
    let line: Int?
    /// The project the path belongs to; nil means the panel's current project. A called Agent's
    /// worktree output carries its own project so the panel reads it through that checkout.
    let projectId: String?
    let token: Int
    let at: Date
}

extension SessionState {
    var isActive: Bool { self == .starting || self == .running || self == .waiting || self == .cancelling }
}

/// What the docks above the composer and the toolbar's activity summary show for one conversation.
private struct SessionDocks {
    var todos: [TodoEntry] = []
    var goal: SessionGoal?
    var jobs: [NativeJob] = []
    var subagents: [SubagentEntry] = []
    var outputs: [SessionOutput] = []
    var backgroundSubagents = 0
    var dock = ActivityDock(compacting: false, background: 0, tasks: [])
    var stopping: Set<String> = []
}

private extension SessionDocks {
    init(_ presentation: TimelinePresentation) {
        self.init(
            todos: presentation.todos, goal: presentation.goal, jobs: presentation.jobs, subagents: presentation.subagents, outputs: presentation.outputs,
            backgroundSubagents: Int(presentation.backgroundSubagents), dock: presentation.dock, stopping: presentation.stoppingActivities
        )
    }
}
